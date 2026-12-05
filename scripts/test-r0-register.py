#!/usr/bin/env python3
"""Unit regressions for R0 evidence and exposure register verification."""
from __future__ import annotations

import copy
import importlib.util
import json
import shutil
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SPEC = importlib.util.spec_from_file_location("verify_r0", REPO_ROOT / "scripts/verify-r0-register.py")
verify_r0 = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(verify_r0)


class R0RegisterTests(unittest.TestCase):
    def test_canonical_repo_passes(self) -> None:
        result = verify_r0.verify_registers(REPO_ROOT)
        self.assertTrue(result["ok"])
        self.assertEqual(result["checked_anchors"], 12)
        self.assertEqual(result["source_candidates"], 16)
        self.assertEqual(result["environment_qualified"], 12)
        self.assertEqual(result["unexposed_r3_candidates"], 10)
        self.assertEqual(result["paid_dispatch_gate"], "HALTED_UNTIL_CANONICAL_LEDGER_READBACK")

    def test_rejects_d01_split_or_j25_leakage(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            r0_src = REPO_ROOT / "docs/research/2026-12-03"
            r0_dst = root / "docs/research/2026-12-03"
            shutil.copytree(r0_src, r0_dst)
            reg = json.loads((r0_dst / "research-register.json").read_text(encoding="utf-8"))
            for rel in list(reg["verified_sha256_anchors"].keys()):
                if not rel.startswith("p1:") and not rel.startswith("docs/research/p1-evidence-verification/"):
                    src_fp = REPO_ROOT / rel
                    dst_fp = root / rel
                    dst_fp.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copy2(src_fp, dst_fp)

            exp_path = r0_dst / "exposure-register.json"
            exp = json.loads(exp_path.read_text(encoding="utf-8"))
            tampered = copy.deepcopy(exp)
            for fam in tampered["families"]:
                if fam["family_id"] == "QUARANTINE-20261202-J-SERIES-AND-C06":
                    fam["allowed_in_r3_independent_pilot"] = True
            exp_path.write_text(json.dumps(tampered), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Quarantined J25"):
                verify_r0.verify_registers(root)

            tampered2 = copy.deepcopy(exp)
            for fam in tampered2["families"]:
                if fam["family_id"] == "D01":
                    fam["member_ids"] = ["d-201"]
            exp_path.write_text(json.dumps(tampered2), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "D01 changed/unchanged"):
                verify_r0.verify_registers(root)


if __name__ == "__main__":
    unittest.main()
