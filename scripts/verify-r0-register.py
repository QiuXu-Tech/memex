#!/usr/bin/env python3
"""Offline verifier for R0 unified evidence, exposure, and ledger register."""
from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
import sys
from pathlib import Path


REQUIRED_STATES = [
    "source_candidate",
    "environment_qualified",
    "workflow_accepted",
    "frozen",
    "dispatched",
    "scored",
]


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def try_git_blob_bytes(repo_root: Path, commit: str, rel_path: str) -> bytes | None:
    if not (repo_root / ".git").exists():
        return None
    proc = subprocess.run(
        ["git", "-C", str(repo_root), "cat-file", "-p", f"{commit}:{rel_path}"],
        capture_output=True,
    )
    return proc.stdout if proc.returncode == 0 else None


def verify_registers(repo_root: Path) -> dict:
    r0_dir = repo_root / "docs/research/2026-12-03"
    reg_path = r0_dir / "research-register.json"
    exp_path = r0_dir / "exposure-register.json"
    status_md_path = r0_dir / "evidence-status.md"

    for fp in (reg_path, exp_path, status_md_path):
        if not fp.is_file():
            raise FileNotFoundError(f"Missing required R0 artifact: {fp}")

    reg = json.loads(reg_path.read_text(encoding="utf-8"))
    exp = json.loads(exp_path.read_text(encoding="utf-8"))

    if reg.get("lifecycle_vocabulary") != REQUIRED_STATES:
        raise ValueError(f"Lifecycle vocabulary mismatch: {reg.get('lifecycle_vocabulary')}")

    p1_commit = reg.get("audited_commits", {}).get("p1_research_branch_commit", "")
    anchors = reg.get("verified_sha256_anchors", {})
    checked_anchors = 0
    for key, expected_sha in anchors.items():
        is_p1 = key.startswith("p1:") or key.startswith("docs/research/p1-evidence-verification/")
        rel_path = key[3:] if key.startswith("p1:") else key
        fp = repo_root / rel_path
        if fp.is_file():
            actual = sha256_bytes(fp.read_bytes())
            if actual != expected_sha:
                raise ValueError(f"SHA-256 mismatch for {key}: {actual} != {expected_sha}")
            checked_anchors += 1
        elif is_p1 and p1_commit:
            blob = try_git_blob_bytes(repo_root, p1_commit, rel_path)
            if blob is not None:
                actual = sha256_bytes(blob)
                if actual != expected_sha:
                    raise ValueError(f"P1 git-blob SHA-256 mismatch for {key}: {actual} != {expected_sha}")
                checked_anchors += 1
        else:
            raise FileNotFoundError(f"Missing in-repo anchored file: {rel_path}")

    candidates = reg["p1_source_candidates"]
    if len(candidates) != 16:
        raise ValueError(f"Expected 16 source candidates, got {len(candidates)}")
    env_ok = [c for c in candidates if c["state_flags"]["environment_qualified"]]
    bounded = [c for c in candidates if not c["state_flags"]["environment_qualified"]]
    if len(env_ok) != 12 or len(bounded) != 4:
        raise ValueError(f"Expected 12 qualified / 4 limited, got {len(env_ok)} / {len(bounded)}")

    unexposed_r3 = [c for c in candidates if c["eligible_for_r3_new_pilot_construction"]]
    if len(unexposed_r3) != 10:
        raise ValueError(f"Expected 10 unexposed qualified candidates after isolating w-101/w-102, got {len(unexposed_r3)}")
    for c in unexposed_r3:
        if c["candidate_id"] in ("pallets__flask-5014", "psf__requests-6028"):
            raise ValueError(f"Development-exposed seed leaked into R3 pool: {c['candidate_id']}")

    packages = reg["p1_workflow_packages"]
    if len(packages) != 11:
        raise ValueError(f"Expected 11 P1 packages, got {len(packages)}")
    if any(p["state_flags"]["workflow_accepted"] or p["state_flags"]["frozen"] or p["state_flags"]["scored"] for p in packages):
        raise ValueError("Accepted/frozen/scored formal P1 tasks must remain zero in R0 snapshot")
    if any(p["independent_human_reviews_completed"] != 0 for p in packages):
        raise ValueError("Blank prepared review packets must not count as completed human reviews")

    families = {f["family_id"]: f for f in exp["families"]}
    if "D01" not in families or sorted(families["D01"]["member_ids"]) != ["d-201", "d-201-unchanged"]:
        raise ValueError("D01 changed/unchanged variants must collapse into a single family D01")
    for idx in range(1, 9):
        fid = f"D0{idx}"
        if fid not in families:
            raise ValueError(f"Missing synthetic family {fid}")
        if families[fid]["allowed_in_r1_holdout"] or families[fid]["allowed_in_r3_independent_pilot"] or families[fid]["allowed_in_r4_confirmatory"]:
            raise ValueError(f"Exposed family {fid} must not enter holdout/pilot/confirmatory sets")

    if "HIST-ER-E01-E24" not in families or len(families["HIST-ER-E01-E24"]["member_ids"]) != 24:
        raise ValueError("E01-E24 historical exposure family incomplete")
    quarantine = families.get("QUARANTINE-20261202-J-SERIES-AND-C06")
    if not quarantine or "J25" not in quarantine["member_ids"]:
        raise ValueError("J25 must be explicitly quarantined pending offline host readback")
    if quarantine["allowed_in_r1_holdout"] or quarantine["allowed_in_r3_independent_pilot"] or quarantine["allowed_in_r4_confirmatory"]:
        raise ValueError("Quarantined J25/offline handoff materials must be blocked from all splits")

    ledger = reg["budget_and_ledger_audit"]
    if ledger["paid_dispatch_gate"] != "HALTED_UNTIL_CANONICAL_LEDGER_READBACK":
        raise ValueError(f"Unexpected paid_dispatch_gate: {ledger['paid_dispatch_gate']}")
    if ledger["current_round_new_paid_budget"] != "0.00":
        raise ValueError("Current round paid budget must be 0.00")

    return {
        "ok": True,
        "checked_anchors": checked_anchors,
        "source_candidates": len(candidates),
        "environment_qualified": len(env_ok),
        "unexposed_r3_candidates": len(unexposed_r3),
        "exposure_families": len(families),
        "paid_dispatch_gate": ledger["paid_dispatch_gate"],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path(__file__).resolve().parent.parent)
    args = parser.parse_args(argv)
    summary = verify_registers(args.repo.resolve())
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
