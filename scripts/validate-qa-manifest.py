#!/usr/bin/env python3
"""Validator for v0.67 G2 QA manifest, licenses, family deduplication, and exposure isolation (T10)."""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path
from typing import Any


REQUIRED_NEG_CATEGORIES = {
    "expired_or_superseded_version": 50,
    "missing_entity_common_words": 50,
    "near_name_wrong_object": 50,
    "partial_evidence_unsupported_claim": 50,
    "unresolved_conflict": 50,
    "wrong_scope_or_session": 50,
}
REQUIRED_ITEM_FIELDS = {
    "id",
    "split",
    "language",
    "source_type",
    "project_id",
    "source_commit",
    "source_license",
    "family_id",
    "template_ancestor",
    "exposure_status",
    "query",
}


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_jsonl(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw.strip()
        if not line:
            continue
        obj = json.loads(line)
        if not isinstance(obj, dict):
            raise ValueError(f"{path}:{lineno}: expected JSON object")
        rows.append(obj)
    return rows


def validate_qa_manifest(
    manifest_path: Path,
    *,
    repo_root: Path | None = None,
    require_unsealed: bool = False,
) -> dict[str, Any]:
    root = (repo_root or manifest_path.parent.parent.parent.parent).resolve()
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    req = manifest.get("design_requirements") or {}
    if req.get("total_items") != 600 or req.get("answerable_items") != 300 or req.get("unanswerable_items") != 300:
        raise ValueError("QA design_requirements must specify 600 total (300 answerable + 300 unanswerable)")
    if req.get("negative_categories") != REQUIRED_NEG_CATEGORIES:
        raise ValueError("QA negative_categories must contain all 6 required categories at 50 items each")
    if int(req.get("min_distinct_families", 0)) < 120:
        raise ValueError("min_distinct_families must be >= 120")
    if int(req.get("min_real_source_items", 0)) < 300:
        raise ValueError("min_real_source_items must be >= 300")
    if int(req.get("min_distinct_projects", 0)) < 8:
        raise ValueError("min_distinct_projects must be >= 8")

    exp_rel = manifest.get("exposure_register_path")
    if not exp_rel:
        raise ValueError("exposure_register_path is required")
    exp_path = (root / exp_rel).resolve() if not Path(exp_rel).is_absolute() else Path(exp_rel)
    if not exp_path.is_file():
        raise FileNotFoundError(f"Missing exposure register: {exp_path}")
    exp_reg = json.loads(exp_path.read_text(encoding="utf-8"))

    proto_rel = manifest.get("protocol_path")
    if proto_rel:
        proto_path = (root / proto_rel).resolve() if not Path(proto_rel).is_absolute() else Path(proto_rel)
        if not proto_path.is_file():
            raise FileNotFoundError(f"Missing protocol file: {proto_path}")
        expected_proto_sha = manifest.get("protocol_sha256")
        if expected_proto_sha and sha256_file(proto_path) != expected_proto_sha:
            raise ValueError("protocol_sha256 mismatch against protocol.md")

    status = manifest.get("status")
    role = manifest.get("role_separation") or {}
    if status == "awaiting_independent_evaluator_unsealing":
        if require_unsealed:
            return {
                "valid_schema": True,
                "ready_for_g2_pass": False,
                "status": "blocked",
                "reason": "awaiting_independent_evaluator_unsealing",
            }
        return {
            "valid_schema": True,
            "ready_for_g2_pass": False,
            "status": "pending_unsealed_bundle",
            "reason": "awaiting_independent_evaluator_unsealing",
        }

    # Full unsealed bundle validation
    impl_id = role.get("implementer_role")
    eval_id = role.get("evaluator_role")
    if not eval_id or eval_id == impl_id:
        raise ValueError("Role separation violation: evaluator_role must be non-empty and distinct from implementer_role")

    artifacts = manifest.get("artifacts") or {}
    for key in ("queries_jsonl", "evaluator_key_jsonl", "licenses_json"):
        entry = artifacts.get(key)
        if not isinstance(entry, dict) or not entry.get("path") or not entry.get("sha256"):
            raise ValueError(f"Unsealed manifest missing path/sha256 for artifacts.{key}")
        fpath = (root / entry["path"]).resolve() if not Path(entry["path"]).is_absolute() else Path(entry["path"])
        if not fpath.is_file():
            raise FileNotFoundError(f"Missing QA artifact {key}: {fpath}")
        if sha256_file(fpath) != entry["sha256"]:
            raise ValueError(f"SHA-256 mismatch for artifacts.{key}")

    q_path = (root / artifacts["queries_jsonl"]["path"]).resolve() if not Path(artifacts["queries_jsonl"]["path"]).is_absolute() else Path(artifacts["queries_jsonl"]["path"])
    k_path = (root / artifacts["evaluator_key_jsonl"]["path"]).resolve() if not Path(artifacts["evaluator_key_jsonl"]["path"]).is_absolute() else Path(artifacts["evaluator_key_jsonl"]["path"])
    queries = load_jsonl(q_path)
    keys = load_jsonl(k_path)

    banned_id_prefixes: list[str] = []
    banned_fam_prefixes: list[str] = []
    banned_phrases: list[str] = []
    for s in exp_reg.get("exposed_sets", []):
        if not s.get("allowed_in_v067_unsealed_qa", False):
            banned_id_prefixes.extend(s.get("banned_id_prefixes", []))
            banned_fam_prefixes.extend(s.get("banned_family_prefixes", []))
            banned_phrases.extend(s.get("banned_phrases", []))

    allowed_licenses = set(req.get("allowed_spdx_licenses", []))
    dev_ancestors: set[str] = set()
    holdout_items: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    seen_query_hashes: set[str] = set()

    for item in queries:
        missing = REQUIRED_ITEM_FIELDS - set(item.keys())
        if missing:
            raise ValueError(f"Item {item.get('id')} missing fields: {sorted(missing)}")
        iid = str(item["id"])
        if iid in seen_ids:
            raise ValueError(f"Duplicate item id: {iid}")
        seen_ids.add(iid)

        q_hash = hashlib.sha256(str(item["query"]).strip().lower().encode("utf-8")).hexdigest()
        if q_hash in seen_query_hashes:
            raise ValueError(f"Duplicate query text hash on {iid}")
        seen_query_hashes.add(q_hash)

        fam = str(item["family_id"])
        anc = str(item["template_ancestor"])
        q_text = str(item["query"])

        if any(iid.startswith(p) for p in banned_id_prefixes):
            raise ValueError(f"Exposed item ID prefix rejected: {iid}")
        if any(fam.startswith(p) for p in banned_fam_prefixes):
            raise ValueError(f"Exposed family prefix rejected: {fam}")
        if any(phrase.lower() in q_text.lower() for phrase in banned_phrases):
            raise ValueError(f"Exposed entity phrase rejected in {iid}")

        if item["split"] == "dev":
            dev_ancestors.add(anc)
        elif item["split"] == "holdout":
            if item["exposure_status"] != "unexposed_holdout":
                raise ValueError(f"Holdout item {iid} must have exposure_status='unexposed_holdout'")
            holdout_items.append(item)
        else:
            raise ValueError(f"Invalid split on {iid}: {item['split']}")

        if item["source_type"] == "real_open_source":
            lic = str(item.get("source_license") or "").strip()
            commit = str(item.get("source_commit") or "").strip()
            proj = str(item.get("project_id") or "").strip()
            if not lic or (allowed_licenses and lic not in allowed_licenses):
                raise ValueError(f"Disallowed or missing SPDX license '{lic}' on {iid}")
            if len(commit) < 7 or not proj:
                raise ValueError(f"Real-source item {iid} missing commit SHA or project_id")

    if len(holdout_items) != 600:
        raise ValueError(f"Expected exactly 600 holdout items, got {len(holdout_items)}")

    holdout_ancestors = {str(i["template_ancestor"]) for i in holdout_items}
    leaked_ancestors = dev_ancestors & holdout_ancestors
    if leaked_ancestors:
        raise ValueError(f"Template ancestor leaked across dev and holdout: {sorted(leaked_ancestors)}")

    distinct_families = {str(i["family_id"]) for i in holdout_items}
    if len(distinct_families) < 120:
        raise ValueError(f"Expected >= 120 distinct holdout families, got {len(distinct_families)}")

    real_items = [i for i in holdout_items if i["source_type"] == "real_open_source"]
    if len(real_items) < 300:
        raise ValueError(f"Expected >= 300 real_open_source holdout items, got {len(real_items)}")
    distinct_projects = {str(i["project_id"]) for i in real_items}
    if len(distinct_projects) < 8:
        raise ValueError(f"Expected >= 8 distinct open-source projects, got {len(distinct_projects)}")

    key_by_id = {str(k["id"]): k for k in keys}
    ans_count = 0
    unans_count = 0
    neg_counts = {k: 0 for k in REQUIRED_NEG_CATEGORIES}
    for item in holdout_items:
        iid = str(item["id"])
        if iid not in key_by_id:
            raise ValueError(f"Missing evaluator key for {iid}")
        k = key_by_id[iid]
        if k.get("answerable") is True:
            if not k.get("allowed_support_ids"):
                raise ValueError(f"Answerable item {iid} missing allowed_support_ids")
            ans_count += 1
        elif k.get("answerable") is False:
            cat = str(k.get("negative_category") or "")
            if cat not in neg_counts:
                raise ValueError(f"Invalid negative_category '{cat}' on {iid}")
            neg_counts[cat] += 1
            unans_count += 1
        else:
            raise ValueError(f"Key {iid} missing boolean answerable")

    if ans_count != 300 or unans_count != 300:
        raise ValueError(f"Expected 300 answerable / 300 unanswerable, got {ans_count} / {unans_count}")
    if neg_counts != REQUIRED_NEG_CATEGORIES:
        raise ValueError(f"Negative category distribution mismatch: {neg_counts}")

    return {
        "valid_schema": True,
        "ready_for_g2_pass": True,
        "status": "validated_unsealed",
        "holdout_count": len(holdout_items),
        "distinct_families": len(distinct_families),
        "real_source_items": len(real_items),
        "distinct_projects": len(distinct_projects),
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Validate v0.67 QA manifest and exposure isolation")
    parser.add_argument("--manifest", default="docs/research/v0.67/qa-manifest.json")
    parser.add_argument("--require-unsealed", action="store_true")
    args = parser.parse_args()

    res = validate_qa_manifest(Path(args.manifest).resolve(), require_unsealed=args.require_unsealed)
    print(json.dumps(res, indent=2))
    if args.require_unsealed and not res["ready_for_g2_pass"]:
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
