#!/usr/bin/env python3
"""Unit tests for scripts/validate-qa-manifest.py (T10)."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("validate_qa_manifest", REPO_ROOT / "scripts" / "validate-qa-manifest.py")
assert SPEC and SPEC.loader
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def build_valid_bundle(tmp: Path) -> Path:
    tmp.mkdir(parents=True, exist_ok=True)
    neg_cats = list(MOD.REQUIRED_NEG_CATEGORIES.keys())
    queries = []
    keys = []
    # 10 dev items with disjoint ancestors
    for i in range(10):
        queries.append({
            "id": f"Q67-DEV-{i:03d}",
            "split": "dev",
            "language": "en",
            "source_type": "adversarial_synthetic",
            "project_id": "synthetic",
            "source_commit": "none",
            "source_license": "MIT",
            "family_id": f"F67-DEV-{i:03d}",
            "template_ancestor": f"ANC-DEV-{i:03d}",
            "exposure_status": "dev_only",
            "query": f"Dev calibration question number {i}?",
        })
    # 600 holdout items: 350 real_open_source across 10 projects, 150 families, 300 answerable + 300 unanswerable
    for i in range(600):
        is_real = i < 350
        iid = f"Q67-H-{i:04d}"
        queries.append({
            "id": iid,
            "split": "holdout",
            "language": "zh" if i % 3 == 0 else "en",
            "source_type": "real_open_source" if is_real else "adversarial_synthetic",
            "project_id": f"org/project-{i % 10}" if is_real else "synthetic-adv",
            "source_commit": f"a1b2c3d4{i:04d}" if is_real else "n/a",
            "source_license": "MIT" if i % 2 == 0 else "Apache-2.0",
            "family_id": f"F67-H-{i % 150:03d}",
            "template_ancestor": f"ANC-H-{i % 150:03d}",
            "exposure_status": "unexposed_holdout",
            "query": f"Unexposed holdout engineering question {i} on shard-{i}?",
        })
        if i < 300:
            keys.append({"id": iid, "answerable": True, "allowed_support_ids": [f"rec-{i}"]})
        else:
            cat = neg_cats[(i - 300) // 50]
            keys.append({"id": iid, "answerable": False, "negative_category": cat})

    q_path = tmp / "queries.jsonl"
    k_path = tmp / "evaluator-key.jsonl"
    l_path = tmp / "licenses.json"
    q_bytes = ("\n".join(json.dumps(x) for x in queries) + "\n").encode("utf-8")
    k_bytes = ("\n".join(json.dumps(x) for x in keys) + "\n").encode("utf-8")
    l_bytes = json.dumps({"projects": [f"org/project-{j}" for j in range(10)]}).encode("utf-8")
    q_path.write_bytes(q_bytes)
    k_path.write_bytes(k_bytes)
    l_path.write_bytes(l_bytes)

    proto_bytes = (REPO_ROOT / "docs/research/v0.67/protocol.md").read_bytes()
    manifest = {
        "schema_version": "v0.67-qa-manifest-1.0",
        "protocol_version": "v0.67-eval-protocol-1.0",
        "protocol_path": str(REPO_ROOT / "docs/research/v0.67/protocol.md"),
        "protocol_sha256": sha256_bytes(proto_bytes),
        "exposure_register_path": str(REPO_ROOT / "docs/research/v0.67/exposure-register.json"),
        "status": "frozen_unsealed",
        "role_separation": {
            "implementer_role": "memex-core-implementer",
            "evaluator_role": "independent-qa-evaluator",
            "self_unseal_prohibited": True,
        },
        "design_requirements": {
            "total_items": 600,
            "answerable_items": 300,
            "unanswerable_items": 300,
            "negative_categories": dict(MOD.REQUIRED_NEG_CATEGORIES),
            "min_distinct_families": 120,
            "min_real_source_items": 300,
            "min_distinct_projects": 8,
            "allowed_spdx_licenses": ["MIT", "Apache-2.0", "BSD-3-Clause"],
        },
        "artifacts": {
            "queries_jsonl": {"path": str(q_path), "sha256": sha256_bytes(q_bytes)},
            "evaluator_key_jsonl": {"path": str(k_path), "sha256": sha256_bytes(k_bytes)},
            "licenses_json": {"path": str(l_path), "sha256": sha256_bytes(l_bytes)},
        },
    }
    m_path = tmp / "qa-manifest.json"
    m_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    return m_path


class TestQaManifestValidator(unittest.TestCase):
    def test_repo_pending_manifest_blocks_when_unsealed_required(self) -> None:
        m_path = REPO_ROOT / "docs/research/v0.67/qa-manifest.json"
        pending = MOD.validate_qa_manifest(m_path, repo_root=REPO_ROOT, require_unsealed=False)
        self.assertTrue(pending["valid_schema"])
        self.assertFalse(pending["ready_for_g2_pass"])
        blocked = MOD.validate_qa_manifest(m_path, repo_root=REPO_ROOT, require_unsealed=True)
        self.assertEqual(blocked["status"], "blocked")

    def test_valid_unsealed_bundle_passes(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            m_path = build_valid_bundle(Path(td))
            res = MOD.validate_qa_manifest(m_path, repo_root=REPO_ROOT, require_unsealed=True)
            self.assertTrue(res["ready_for_g2_pass"])
            self.assertEqual(res["holdout_count"], 600)
            self.assertGreaterEqual(res["distinct_families"], 120)
            self.assertGreaterEqual(res["real_source_items"], 300)
            self.assertGreaterEqual(res["distinct_projects"], 8)

    def test_rejects_self_unseal_ancestor_leak_missing_license_and_exposed_phrase(self) -> None:
        # 1. Self-unseal rejected
        with tempfile.TemporaryDirectory() as td:
            m_path = build_valid_bundle(Path(td))
            data = json.loads(m_path.read_text(encoding="utf-8"))
            data["role_separation"]["evaluator_role"] = data["role_separation"]["implementer_role"]
            m_path.write_text(json.dumps(data), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Role separation violation"):
                MOD.validate_qa_manifest(m_path, repo_root=REPO_ROOT, require_unsealed=True)

        # 2. Cross-split template_ancestor leak rejected
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            m_path = build_valid_bundle(tmp)
            q_path = tmp / "queries.jsonl"
            rows = [json.loads(line) for line in q_path.read_text(encoding="utf-8").splitlines() if line.strip()]
            rows[15]["template_ancestor"] = "ANC-DEV-000"
            q_bytes = ("\n".join(json.dumps(x) for x in rows) + "\n").encode("utf-8")
            q_path.write_bytes(q_bytes)
            data = json.loads(m_path.read_text(encoding="utf-8"))
            data["artifacts"]["queries_jsonl"]["sha256"] = sha256_bytes(q_bytes)
            m_path.write_text(json.dumps(data), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Template ancestor leaked"):
                MOD.validate_qa_manifest(m_path, repo_root=REPO_ROOT, require_unsealed=True)

        # 3. Exposed Marigold Narrows phrase or missing license rejected
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            m_path = build_valid_bundle(tmp)
            q_path = tmp / "queries.jsonl"
            rows = [json.loads(line) for line in q_path.read_text(encoding="utf-8").splitlines() if line.strip()]
            rows[20]["query"] = "What is the Marigold Narrows signature?"
            q_bytes = ("\n".join(json.dumps(x) for x in rows) + "\n").encode("utf-8")
            q_path.write_bytes(q_bytes)
            data = json.loads(m_path.read_text(encoding="utf-8"))
            data["artifacts"]["queries_jsonl"]["sha256"] = sha256_bytes(q_bytes)
            m_path.write_text(json.dumps(data), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Exposed entity phrase rejected"):
                MOD.validate_qa_manifest(m_path, repo_root=REPO_ROOT, require_unsealed=True)

        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            m_path = build_valid_bundle(tmp)
            q_path = tmp / "queries.jsonl"
            rows = [json.loads(line) for line in q_path.read_text(encoding="utf-8").splitlines() if line.strip()]
            rows[12]["source_license"] = "GPL-3.0-only"
            q_bytes = ("\n".join(json.dumps(x) for x in rows) + "\n").encode("utf-8")
            q_path.write_bytes(q_bytes)
            data = json.loads(m_path.read_text(encoding="utf-8"))
            data["artifacts"]["queries_jsonl"]["sha256"] = sha256_bytes(q_bytes)
            m_path.write_text(json.dumps(data), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Disallowed or missing SPDX license"):
                MOD.validate_qa_manifest(m_path, repo_root=REPO_ROOT, require_unsealed=True)


if __name__ == "__main__":
    unittest.main()
