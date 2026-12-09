#!/usr/bin/env python3
"""End-to-end pure-stdlib self-test suite for Memex v0.68 CG4 & CG5 external execution kit."""

from __future__ import annotations

import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from typing import Any, Dict, List
import unittest

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
CG4_SCRIPT = SCRIPTS_DIR / "run-v068-cg4-external.sh"
PREPARE_R0_SCRIPT = SCRIPTS_DIR / "prepare-w4-3-r0-package.py"
SCORER_SCRIPT = SCRIPTS_DIR / "v068-three-arm-scorer.py"
RELEASE_GATES_SCRIPT = SCRIPTS_DIR / "check-v068-release-gates.py"

PREREG_TEMPLATE = REPO_ROOT / "docs/research/v0.68/templates/r0-w4-3-preregistration.template.json"
WORKSHEET_TEMPLATE = REPO_ROOT / "docs/research/v0.68/templates/w4-3-blind-scoring-worksheet.template.jsonl"
BLIND_GUIDE_MD = REPO_ROOT / "docs/research/v0.68/templates/w4-3-blind-scoring-guide.zh-CN.md"
RUNBOOK_MD = REPO_ROOT / "docs/releases/v0.68-external-execution-runbook.zh-CN.md"


def _load_module(name: str, path: Path) -> Any:
    spec = importlib.util.spec_from_file_location(name, path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


r0_pkg = _load_module("prepare_w4_3_r0_package", PREPARE_R0_SCRIPT)
scorer = r0_pkg.scorer


def _build_synthetic_unsealed_600_qa_bundle(bundle_dir: Path) -> Path:
    """Construct a valid 600-item unsealed holdout QA bundle isolated from all exposed v0.67 sets."""
    bundle_dir.mkdir(parents=True, exist_ok=True)
    neg_cats = [
        "expired_or_superseded_version",
        "missing_entity_common_words",
        "near_name_wrong_object",
        "partial_evidence_unsupported_claim",
        "unresolved_conflict",
        "wrong_scope_or_session",
    ]
    projects = [f"org-ext/clean-repo-{i:02d}" for i in range(1, 11)]
    licenses = ["MIT", "Apache-2.0", "BSD-3-Clause", "ISC"]

    queries: List[Dict[str, Any]] = []
    keys: List[Dict[str, Any]] = []

    for idx in range(600):
        iid = f"extv068-q-{idx:04d}"
        fam = f"extfam-{idx % 150:03d}"
        anc = f"extanc-{idx % 150:03d}"
        is_real = idx < 360
        proj = projects[idx % len(projects)]
        lic = licenses[idx % len(licenses)]
        queries.append({
            "id": iid,
            "split": "holdout",
            "language": "zh-CN" if idx % 2 == 0 else "en",
            "source_type": "real_open_source" if is_real else "synthetic_controlled",
            "project_id": proj,
            "source_commit": f"{(idx + 1000):07x}9a8b7c6d",
            "source_license": lic,
            "family_id": fam,
            "template_ancestor": anc,
            "exposure_status": "unexposed_holdout",
            "query": f"Independent holdout verification query #{idx} on {proj} subsystem state invariant?",
        })
        if idx < 300:
            keys.append({
                "id": iid,
                "answerable": True,
                "allowed_support_ids": [f"doc-ext-{idx:04d}"],
            })
        else:
            cat = neg_cats[(idx - 300) // 50]
            keys.append({
                "id": iid,
                "answerable": False,
                "negative_category": cat,
            })

    q_path = bundle_dir / "queries.jsonl"
    k_path = bundle_dir / "evaluator-key.jsonl"
    l_path = bundle_dir / "licenses.json"
    q_path.write_text("\n".join(json.dumps(x) for x in queries) + "\n", encoding="utf-8")
    k_path.write_text("\n".join(json.dumps(x) for x in keys) + "\n", encoding="utf-8")
    l_path.write_text(json.dumps({"projects": projects, "spdx": licenses}, indent=2) + "\n", encoding="utf-8")

    sha = lambda p: hashlib.sha256(p.read_bytes()).hexdigest()  # noqa: E731
    base_manifest = json.loads((REPO_ROOT / "docs/research/v0.67/qa-manifest.json").read_text(encoding="utf-8"))
    base_manifest["status"] = "unsealed_by_independent_evaluator"
    base_manifest["protocol_path"] = str((REPO_ROOT / "docs/research/v0.67/protocol.md").resolve())
    base_manifest["exposure_register_path"] = str((REPO_ROOT / "docs/research/v0.67/exposure-register.json").resolve())
    base_manifest["role_separation"]["evaluator_role"] = "external-independent-qa-auditor"
    base_manifest["artifacts"] = {
        "queries_jsonl": {"path": str(q_path), "sha256": sha(q_path)},
        "evaluator_key_jsonl": {"path": str(k_path), "sha256": sha(k_path)},
        "licenses_json": {"path": str(l_path), "sha256": sha(l_path)},
    }
    m_path = bundle_dir / "unsealed-qa-manifest.json"
    m_path.write_text(json.dumps(base_manifest, indent=2) + "\n", encoding="utf-8")
    return m_path


class TestV068ExternalKit(unittest.TestCase):
    def _subproc_env(self, extra: Dict[str, str] | None = None) -> Dict[str, str]:
        env = dict(os.environ)
        env["REMY_SHELL_EXPLICIT_CWD"] = "1"
        env.pop("BASH_ENV", None)
        if extra:
            env.update(extra)
        return env

    def test_01_cg4_smoke_selftest_and_low_ram_fail_closed(self) -> None:
        self.assertTrue(os.access(CG4_SCRIPT, os.X_OK), "run-v068-cg4-external.sh must be executable (+x)")
        proc = subprocess.run(
            ["bash", str(CG4_SCRIPT), "--smoke-selftest"],
            cwd=str(REPO_ROOT),
            env=self._subproc_env(),
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, f"smoke-selftest failed:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}")
        self.assertIn("[CG4 自检通过]", proc.stdout)

        with tempfile.TemporaryDirectory() as tmp:
            low_ram_proc = subprocess.run(
                ["bash", str(CG4_SCRIPT), "--allow-dirty", "--scale-only", "--out-dir", tmp],
                cwd=str(REPO_ROOT),
                env=self._subproc_env({"MEMEX_CG4_RAM_BYTES_OVERRIDE": str(8 * (1024 ** 3))}),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(low_ram_proc.returncode, 2, low_ram_proc.stderr)
            self.assertIn("42.00 GiB", low_ram_proc.stderr)

    def test_02_cg4_qa_receipt_honesty_and_unsealed_verification(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # 1) Repo's sealed qa-manifest.json MUST produce BLOCKED receipt and exit non-zero (3)
            out_sealed = root / "out_sealed"
            p_sealed = subprocess.run(
                [
                    "bash", str(CG4_SCRIPT),
                    "--qa-only", "--allow-dirty",
                    "--qa-manifest", str(REPO_ROOT / "docs/research/v0.67/qa-manifest.json"),
                    "--out-dir", str(out_sealed),
                ],
                cwd=str(REPO_ROOT),
                env=self._subproc_env(),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_sealed.returncode, 3, p_sealed.stderr)
            sealed_receipt = json.loads((out_sealed / "unsealed-600-qa-receipt.json").read_text(encoding="utf-8"))
            for req_key in ("status", "totalQueries", "unsealedIndependentCorpus", "falseAcceptances", "manifestSha256", "evaluatedCommit", "generatedAt"):
                self.assertIn(req_key, sealed_receipt)
            self.assertEqual(sealed_receipt["status"], "BLOCKED")
            self.assertIs(sealed_receipt["unsealedIndependentCorpus"], False)
            self.assertIsNone(sealed_receipt["falseAcceptances"])
            self.assertTrue((out_sealed / "cg4-execution-manifest.json").is_file())

            # 2) Valid unsealed 600-item manifest WITHOUT real eval results MUST still be BLOCKED (never fabricate PASS)
            unsealed_manifest = _build_synthetic_unsealed_600_qa_bundle(root / "qa_bundle")
            out_no_eval = root / "out_no_eval"
            p_no_eval = subprocess.run(
                [
                    "bash", str(CG4_SCRIPT),
                    "--qa-only", "--allow-dirty",
                    "--qa-manifest", str(unsealed_manifest),
                    "--out-dir", str(out_no_eval),
                ],
                cwd=str(REPO_ROOT),
                env=self._subproc_env(),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_no_eval.returncode, 3, p_no_eval.stderr)
            no_eval_receipt = json.loads((out_no_eval / "unsealed-600-qa-receipt.json").read_text(encoding="utf-8"))
            self.assertEqual(no_eval_receipt["status"], "BLOCKED")
            self.assertIs(no_eval_receipt["unsealedIndependentCorpus"], True)
            self.assertIsNone(no_eval_receipt["falseAcceptances"])

            # 3) Valid unsealed 600-item manifest WITH real eval results produces PASS receipt
            eval_res_path = root / "qa_eval_results.json"
            eval_res_path.write_text(
                json.dumps({
                    "totalQueries": 600,
                    "falseAcceptances": 0,
                    "manifestSha256": hashlib.sha256(unsealed_manifest.read_bytes()).hexdigest(),
                }, indent=2) + "\n",
                encoding="utf-8",
            )
            out_pass = root / "out_pass"
            p_pass = subprocess.run(
                [
                    "bash", str(CG4_SCRIPT),
                    "--qa-only", "--allow-dirty",
                    "--qa-manifest", str(unsealed_manifest),
                    "--qa-eval-results", str(eval_res_path),
                    "--out-dir", str(out_pass),
                ],
                cwd=str(REPO_ROOT),
                env=self._subproc_env(),
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_pass.returncode, 0, p_pass.stderr)
            pass_receipt = json.loads((out_pass / "unsealed-600-qa-receipt.json").read_text(encoding="utf-8"))
            self.assertEqual(pass_receipt["status"], "PASS")
            self.assertEqual(pass_receipt["totalQueries"], 600)
            self.assertIs(pass_receipt["unsealedIndependentCorpus"], True)
            self.assertEqual(pass_receipt["falseAcceptances"], 0)
            exec_manifest = json.loads((out_pass / "cg4-execution-manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(exec_manifest["overallExitCode"], 0)
            self.assertGreaterEqual(len(exec_manifest["artifacts"]), 2)

    def test_03_templates_and_runbook_contracts(self) -> None:
        prereg = json.loads(PREREG_TEMPLATE.read_text(encoding="utf-8"))
        self.assertEqual(prereg["protocolId"], "MEMEX-V068-W4-3-PROTOCOL-v1.0")
        self.assertEqual(prereg["schemaVersion"], scorer.SCHEMA_VERSION)
        self.assertEqual(prereg["r0BudgetAuthId"], "R0-2026-W43-PENDING-AUTH")
        self.assertEqual(prereg["allowedStatisticalUnits"], ["project", "project_family"])
        self.assertEqual(set(scorer.THRESHOLD_MAP) - set(prereg["thresholds"]), set())
        self.assertGreaterEqual(prereg["blindingPlan"]["minIndependentReviewers"], 2)

        # Unmodified template MUST be rejected by freeze because of PENDING r0BudgetAuthId / empty commit
        with tempfile.TemporaryDirectory() as tmp:
            p_rej = subprocess.run(
                [
                    sys.executable, "-W", "error", str(PREPARE_R0_SCRIPT),
                    "freeze", "--input", str(PREREG_TEMPLATE), "--out", str(Path(tmp) / "frozen.json"),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_rej.returncode, 2)
            self.assertIn("PENDING", p_rej.stderr.upper())

        # Worksheet template MUST have zero blinding leaks and valid 19-registry failure codes
        ws_text = WORKSHEET_TEMPLATE.read_text(encoding="utf-8")
        r0_pkg._assert_zero_blinding_leak(ws_text)
        ws_rows = [json.loads(line) for line in ws_text.splitlines() if line.strip()]
        self.assertGreaterEqual(len(ws_rows), 6)
        for idx, row in enumerate(ws_rows, start=1):
            r0_pkg._validate_single_review_row(row, f"template[{idx}]")

        for doc_path in (BLIND_GUIDE_MD, RUNBOOK_MD):
            txt = doc_path.read_text(encoding="utf-8")
            self.assertIn("prepare-w4-3-r0-package.py", txt)
            self.assertIn("v068-three-arm-scorer.py", txt)
        self.assertIn("run-v068-cg4-external.sh", RUNBOOK_MD.read_text(encoding="utf-8"))

    def test_04_w4_3_end_to_end_freeze_blind_unblind_score_and_full_release_audit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # 1) Fill R0 preregistration template and freeze
            filled = json.loads(PREREG_TEMPLATE.read_text(encoding="utf-8"))
            filled["r0BudgetAuthId"] = "R0-2026-W43-009"
            filled["candidateGitCommit"] = "c59959c0123456789abcdef0123456789abcdef0"
            filled["hostEnvironment"]["hostVersion"] = "1.0.28"
            filled_path = root / "r0-filled.json"
            frozen_path = root / "frozen-thresholds.json"
            frozen_sha_path = root / "frozen-thresholds.json.sha256"
            filled_path.write_text(json.dumps(filled, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

            p_freeze = subprocess.run(
                [
                    sys.executable, "-W", "error", str(PREPARE_R0_SCRIPT),
                    "freeze", "--input", str(filled_path), "--out", str(frozen_path), "--out-sha256", str(frozen_sha_path),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_freeze.returncode, 0, p_freeze.stderr)
            freeze_receipt = json.loads(p_freeze.stdout)
            frozen_sha = freeze_receipt["frozenThresholdsSha256"]
            self.assertEqual(len(frozen_sha), 64)
            self.assertEqual(frozen_sha, hashlib.sha256(frozen_path.read_bytes()).hexdigest())

            # 2) Build raw 12-project three-arm execution metadata JSONL (including 1 timed-out Arm A unit)
            raw_units: List[Dict[str, Any]] = []
            reg_units = filled["registeredUnits"]
            n_units = len(reg_units)
            for idx, ru in enumerate(reg_units, start=1):
                uid = ru["unitId"]
                a_status = "timeout" if idx == n_units else "completed"
                base_dir = f"/var/tmp/w43-e2e/{uid}"
                raw_units.append({
                    "unitId": uid,
                    "statisticalUnit": ru["statisticalUnit"],
                    "arms": {
                        scorer.ARM_A: {
                            "status": a_status,
                            "worktreePath": f"{base_dir}/slot1/wt",
                            "memexRoot": None,
                            "levels": [],
                            "contextTools": False,
                            "aggregateProjectCost": {
                                "totalTokens": 420000,
                                "totalWallClockSec": 2150.0,
                                "totalToolCalls": 115,
                                "conversationsCount": 4,
                                "costScope": "all_participating_conversations",
                            },
                        },
                        scorer.ARM_B: {
                            "status": "completed",
                            "worktreePath": f"{base_dir}/slot2/wt",
                            "memexRoot": f"{base_dir}/slot2/memex",
                            "levels": ["l2"],
                            "contextTools": True,
                            "contextMechanisms": {k: 0.97 for k in scorer.CONTEXT_MECHANISM_KEYS},
                            "componentPerformance": {"materializeLatenciesMs": [12.4, 15.1, 18.6]},
                            "aggregateProjectCost": {
                                "totalTokens": 340000,
                                "totalWallClockSec": 1680.0,
                                "totalToolCalls": 92,
                                "conversationsCount": 4,
                                "costScope": "all_participating_conversations",
                            },
                        },
                        scorer.ARM_C: {
                            "status": "completed",
                            "worktreePath": f"{base_dir}/slot3/wt",
                            "memexRoot": f"{base_dir}/slot3/memex",
                            "levels": ["l2", "l3"],
                            "contextTools": True,
                            "contextMechanisms": {k: 0.99 for k in scorer.CONTEXT_MECHANISM_KEYS},
                            "componentPerformance": {
                                "materializeLatenciesMs": [11.8, 14.2, 16.9],
                                "syncDeltaLatenciesMs": [4.1, 5.6, 7.8],
                            },
                            "aggregateProjectCost": {
                                "totalTokens": 255000,
                                "totalWallClockSec": 1190.0,
                                "totalToolCalls": 68,
                                "conversationsCount": 4,
                                "costScope": "all_participating_conversations",
                            },
                        },
                    },
                })
            raw_runs_path = root / "raw-host-runs.jsonl"
            raw_runs_path.write_text("\n".join(json.dumps(u) for u in raw_units) + "\n", encoding="utf-8")

            # 3) Run blind packaging
            sealed_key_path = root / "blind-key-SEALED.json"
            blank_ws_path = root / "blind-worksheet.jsonl"
            p_blind = subprocess.run(
                [
                    sys.executable, "-W", "error", str(PREPARE_R0_SCRIPT),
                    "blind",
                    "--frozen-thresholds", str(frozen_path),
                    "--expected-thresholds-sha256", frozen_sha,
                    "--raw-runs-jsonl", str(raw_runs_path),
                    "--reviewers", "rev_alpha,rev_beta",
                    "--out-sealed-key", str(sealed_key_path),
                    "--out-worksheet", str(blank_ws_path),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_blind.returncode, 0, p_blind.stderr)
            ws_raw_text = blank_ws_path.read_text(encoding="utf-8")
            r0_pkg._assert_zero_blinding_leak(ws_raw_text)
            blank_rows = [json.loads(line) for line in ws_raw_text.splitlines() if line.strip()]
            self.assertEqual(len(blank_rows), n_units * 3 * 2)

            # 4) Simulate 2 independent blind reviewers + 1 high-spread packet requiring 3rd arbiter adjudication
            sealed_doc = json.loads(sealed_key_path.read_text(encoding="utf-8"))
            pkt_oracle = {p["blindPacketId"]: p for p in sealed_doc["packets"]}
            disputed_pid = sealed_doc["packets"][0]["blindPacketId"]

            scored_rows: List[Dict[str, Any]] = []
            for row in blank_rows:
                pid = row["blindPacketId"]
                rid = row["reviewerId"]
                oracle = pkt_oracle[pid]
                arm = oracle["arm"]
                st = oracle["machineMetadata"]["status"]
                delta = 0.01 if rid == "rev_alpha" else -0.01

                if arm == scorer.ARM_A:
                    uqg = (st == "completed") and (int(oracle["unitId"].rsplit("-", 1)[1]) % 2 == 0)
                    succ = 1.0 if uqg else 0.0
                    c_score, r_rate, g_score, h_rate, col_score, dup_rate = 0.50, 0.52, 0.58, 0.36, 0.44, 0.46
                    fails = [
                        {"goal": scorer.G1, "code": "dropped_active_constraint", "count": 2},
                        {"goal": scorer.G2, "code": "stale_against_worktree", "count": 1},
                        {"goal": scorer.G3, "code": "duplicate_investigation_or_impl", "count": 2},
                    ]
                elif arm == scorer.ARM_B:
                    uqg = True
                    succ = 1.0
                    c_score, r_rate, g_score, h_rate, col_score, dup_rate = 0.88, 0.90, 0.87, 0.10, 0.53, 0.35
                    fails = [{"goal": scorer.G3, "code": "handoff_blocker_omission", "count": 1}]
                else:
                    uqg = True
                    succ = 1.0
                    c_score, r_rate, g_score, h_rate, col_score, dup_rate = 0.93, 0.95, 0.92, 0.05, 0.92, 0.06
                    fails = []

                filled_row = dict(row)
                filled_row.update({
                    "unifiedQualityGatePassed": uqg,
                    "taskSuccess": succ,
                    "compactionContinuityScore": round(c_score + delta, 4),
                    "activeConstraintRetentionRate": round(r_rate + delta, 4),
                    "buildGroundingScore": round(g_score + delta, 4),
                    "hallucinationRate": round(max(0.0, h_rate - delta), 4),
                    "projectCollaborationEfficiencyScore": round(col_score + delta, 4),
                    "duplicateWorkRate": round(max(0.0, dup_rate - delta), 4),
                    "failures": fails,
                    "evidenceNotes": f"Independent blind inspection by {rid} on packet {pid}.",
                })
                if pid == disputed_pid and rid == "rev_beta":
                    # Inject > 0.20 spread to trigger mandatory arbitration gate
                    filled_row["compactionContinuityScore"] = round(max(0.0, filled_row["compactionContinuityScore"] - 0.35), 4)
                scored_rows.append(filled_row)

            # Negative check A: Unresolved disagreement (> 0.20 spread) MUST fail-closed in unblind
            unresolved_ws = root / "scored-unresolved.jsonl"
            unresolved_ws.write_text("\n".join(json.dumps(r) for r in scored_rows) + "\n", encoding="utf-8")
            p_unres = subprocess.run(
                [
                    sys.executable, "-W", "error", str(PREPARE_R0_SCRIPT),
                    "unblind",
                    "--sealed-key", str(sealed_key_path),
                    "--scored-worksheet", str(unresolved_ws),
                    "--out-runs-jsonl", str(root / "bad-out.jsonl"),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_unres.returncode, 2)
            self.assertIn("adjudication", p_unres.stderr.lower())

            # Add independent 3rd arbiter row to resolve disputed_pid
            arb_template = copy.deepcopy(next(r for r in scored_rows if r["blindPacketId"] == disputed_pid and r["reviewerId"] == "rev_alpha"))
            arb_template["reviewerId"] = "rev_arbiter_03"
            arb_template["isAdjudication"] = True
            arb_template["evidenceNotes"] = f"Third-arbiter adjudication resolving compaction score discrepancy on {disputed_pid}."
            scored_rows.append(arb_template)

            scored_ws_path = root / "scored-complete.jsonl"
            scored_ws_path.write_text("\n".join(json.dumps(r) for r in scored_rows) + "\n", encoding="utf-8")

            # Negative check B: Dropping a packet violates denominator conservation
            dropped_ws = root / "scored-dropped.jsonl"
            last_pid = sealed_doc["packets"][-1]["blindPacketId"]
            dropped_ws.write_text(
                "\n".join(json.dumps(r) for r in scored_rows if r["blindPacketId"] != last_pid) + "\n",
                encoding="utf-8",
            )
            p_drop = subprocess.run(
                [
                    sys.executable, "-W", "error", str(PREPARE_R0_SCRIPT),
                    "unblind",
                    "--sealed-key", str(sealed_key_path),
                    "--scored-worksheet", str(dropped_ws),
                    "--out-runs-jsonl", str(root / "bad-drop.jsonl"),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_drop.returncode, 2)

            # Negative check C: Tampering with sealed arm mapping violates commitment hash
            tampered_key = copy.deepcopy(sealed_doc)
            diff_idx = next(
                i for i, pkt in enumerate(tampered_key["packets"])
                if pkt["arm"] != tampered_key["packets"][0]["arm"]
            )
            tampered_key["packets"][0]["arm"], tampered_key["packets"][diff_idx]["arm"] = (
                tampered_key["packets"][diff_idx]["arm"],
                tampered_key["packets"][0]["arm"],
            )
            tampered_key_path = root / "blind-key-TAMPERED.json"
            tampered_key_path.write_text(json.dumps(tampered_key) + "\n", encoding="utf-8")
            p_tamp = subprocess.run(
                [
                    sys.executable, "-W", "error", str(PREPARE_R0_SCRIPT),
                    "unblind",
                    "--sealed-key", str(tampered_key_path),
                    "--scored-worksheet", str(scored_ws_path),
                    "--out-runs-jsonl", str(root / "bad-tamper.jsonl"),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_tamp.returncode, 2)
            self.assertIn("mappingCommitmentSha256", p_tamp.stderr)

            # 5) Valid unblind -> v068-three-arm-scorer.py -> check-v068-release-gates.py --mode full_release
            unblinded_runs_path = root / "acceptance-runs.jsonl"
            unblind_audit_path = root / "unblind-audit.json"
            p_unblind = subprocess.run(
                [
                    sys.executable, "-W", "error", str(PREPARE_R0_SCRIPT),
                    "unblind",
                    "--sealed-key", str(sealed_key_path),
                    "--scored-worksheet", str(scored_ws_path),
                    "--frozen-thresholds", str(frozen_path),
                    "--out-runs-jsonl", str(unblinded_runs_path),
                    "--out-audit-json", str(unblind_audit_path),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_unblind.returncode, 0, p_unblind.stderr)
            unblind_audit = json.loads(unblind_audit_path.read_text(encoding="utf-8"))
            self.assertEqual(unblind_audit["adjudicatedPacketsCount"], 1)
            self.assertEqual(unblind_audit["registeredUnitsN"], 12)

            three_arm_receipt_json = root / "three-arm-acceptance-receipt.json"
            three_arm_receipt_md = root / "three-arm-acceptance-receipt.md"
            p_score = subprocess.run(
                [
                    sys.executable, "-W", "error", str(SCORER_SCRIPT),
                    "--runs-jsonl", str(unblinded_runs_path),
                    "--tier", "frozen_three_arm_acceptance",
                    "--frozen-thresholds", str(frozen_path),
                    "--expected-thresholds-sha256", frozen_sha,
                    "--evaluated-goals", "G1,G2,G3",
                    "--claim-improvement",
                    "--out-json", str(three_arm_receipt_json),
                    "--out-md", str(three_arm_receipt_md),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_score.returncode, 0, p_score.stderr)
            scored_doc = json.loads(three_arm_receipt_json.read_text(encoding="utf-8"))
            self.assertIs(scored_doc["taskLevelImprovementClaimed"], True)
            self.assertIs(scored_doc["taskGoals"]["unifiedQualityGateRequired"], True)
            self.assertIs(scored_doc["taskGoals"]["allConversationsCostAggregated"], True)
            self.assertEqual(scored_doc["taskGoals"]["registeredN"], 12)
            self.assertEqual(scored_doc["taskGoals"]["completedN"], 11)
            self.assertEqual(scored_doc["taskGoals"]["failedOrTimedOutN"], 1)
            self.assertIn("aggregateCost", scored_doc["taskGoals"]["byArm"][scorer.ARM_C])

            # Verify seamless compatibility with check-v068-release-gates.py --mode full_release
            mock_scale_200m = root / "scale-200m.json"
            mock_scale_200m.write_text(
                json.dumps({
                    "schemaVersion": scorer.SCHEMA_VERSION,
                    "evaluationTier": "offline_mechanism_only",
                    "taskLevelImprovementClaimed": False,
                    "taskGoals": None,
                    "status": "ok",
                    "preset": "200m",
                    "detectedRamGiB": 64.0,
                    "requiredContextCoverageRate": 1,
                }) + "\n",
                encoding="utf-8",
            )
            mock_qa_pass = root / "qa-600-pass.json"
            mock_qa_pass.write_text(
                json.dumps({
                    "schemaVersion": scorer.SCHEMA_VERSION,
                    "evaluationTier": "offline_mechanism_only",
                    "taskLevelImprovementClaimed": False,
                    "taskGoals": None,
                    "status": "PASS",
                    "totalQueries": 600,
                    "unsealedIndependentCorpus": True,
                    "falseAcceptances": 0,
                    "manifestSha256": "a" * 64,
                    "evaluatedCommit": filled["candidateGitCommit"],
                    "generatedAt": "2026-12-10T00:00:00Z",
                }) + "\n",
                encoding="utf-8",
            )
            full_audit_json = root / "release-gate-audit-full.json"
            p_gates = subprocess.run(
                [
                    sys.executable, "-W", "error", str(RELEASE_GATES_SCRIPT),
                    "--offline-receipt", str(REPO_ROOT / "docs/research/v0.68/offline-mechanism-receipt.json"),
                    "--scale-10m-receipt", str(REPO_ROOT / "docs/research/v0.68/scale-10m-effective-assembly.json"),
                    "--scale-100m-receipt", str(mock_scale_200m),
                    "--unsealed-qa-receipt", str(mock_qa_pass),
                    "--three-arm-receipt", str(three_arm_receipt_json),
                    "--mode", "full_release",
                    "--out-json", str(full_audit_json),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(p_gates.returncode, 0, p_gates.stderr)
            full_audit = json.loads(full_audit_json.read_text(encoding="utf-8"))
            self.assertIs(full_audit["overallReleaseReady"], True)
            for gid in ("CG0", "CG1", "CG2", "CG3", "CG4", "CG5"):
                self.assertEqual(full_audit["gates"][gid]["status"], "PASS")


if __name__ == "__main__":
    unittest.main(verbosity=2)
