#!/usr/bin/env python3
"""Unit tests for Memex v0.68.0 release gate & three-tier honesty auditor."""

from __future__ import annotations

import copy
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from typing import Any
import unittest

SCRIPT_PATH = Path(__file__).resolve().parent / "check-v068-release-gates.py"


def _load_auditor() -> Any:
    spec = importlib.util.spec_from_file_location("check_v068_release_gates", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


AUDITOR = _load_auditor()


def make_offline() -> dict[str, Any]:
    v068 = {
        "withinBudget": True, "activeConstraintRecall": 1, "retractedConstraintLeakCount": 0,
        "rejectedOptionRecall": 1, "supersededLeakageCount": 0, "silentOmissionCount": 0,
        "pinnedCardsInStore": 3, "singleSidedConflictCount": 0, "staleReceiptDetectionRate": 1,
    }
    return {
        "schemaVersion": "memex-extra-context-goals-v1.0",
        "evaluationTier": "offline_mechanism_only",
        "taskLevelImprovementClaimed": False,
        "taskGoals": None,
        "contextMechanisms": {
            "conflictBothSidesPreservedRate": 1,
            "epistemicTaggingAccuracyRate": 1,
            "worktreeStaleDetectionRate": 1,
            "metricAudit": {
                "conflictBothSidesPreservedRate": {"numerator": 5, "denominator": 5, "rate": 1, "status": "measured"},
                "epistemicTaggingAccuracyRate": {"numerator": 24, "denominator": 24, "rate": 1, "status": "measured"},
                "worktreeStaleDetectionRate": {"numerator": 3, "denominator": 3, "rate": 1, "status": "measured"},
            },
            "compactionContinuity": {
                "checkpoints": [
                    {
                        "compactionCount": c,
                        "withinBudget": True,
                        "memexV068": {**v068, "staleReceiptDetectionRate": None if c == 1 else 1},
                    }
                    for c in (1, 10, 15, 20)
                ],
                "kvLeadingAnchorIdenticalAcross25Queries": True,
            },
            "epistemicGrounding": {"conflictBothSidesPreservedRate": 1, "epistemicTaggingAccuracyRate": 1, "worktreeStaleDetectionRate": 1},
            "projectCoordination": {
                "conversationsSimulated": 4, "crossSessionL2LeakCount": 0, "unverifiedL3PollutionCount": 0,
                "staleOverwriteLeakCount": 0, "concurrentConflictDetectionRate": 1, "conflictsResolvedCleanly": 2,
                "handoffRaceDuplicatePickups": 0,
            },
        },
        "componentPerformance": {"materializeP95Ms": 14.8, "syncDeltaP95Ms": 4.2},
    }


def make_10m() -> dict[str, Any]:
    return {"status": "ok", "preset": "10m", "detectedRamGiB": 32.0, "requiredContextCoverageRate": 1, "taskLevelImprovementClaimed": False}


def make_100m() -> dict[str, Any]:
    return {"status": "ok", "preset": "100m", "detectedRamGiB": 64.0, "requiredContextCoverageRate": 1, "taskLevelImprovementClaimed": False}


def make_qa() -> dict[str, Any]:
    return {"status": "PASS", "totalQueries": 640, "unsealedIndependentCorpus": True, "falseAcceptances": 0, "taskLevelImprovementClaimed": False}


def make_3arm() -> dict[str, Any]:
    return {
        "schemaVersion": "memex-extra-context-goals-v1.0",
        "evaluationTier": "frozen_three_arm_acceptance",
        "taskLevelImprovementClaimed": True,
        "taskGoals": {
            "statisticalUnit": "project", "registeredN": 24, "completedN": 23, "failedOrTimedOutN": 1,
            "armsExecuted": [
                "A_host_native_compaction",
                "B_session_l2_extra_context",
                "C_session_l2_plus_project_l3",
            ],
            "byArm": {
                "A_host_native_compaction": {"taskSuccessRate": 0.54},
                "B_session_l2_extra_context": {"taskSuccessRate": 0.79},
                "C_session_l2_plus_project_l3": {"taskSuccessRate": 0.92},
            },
        },
    }


class TestV068ReleaseGates(unittest.TestCase):
    def _cli(self, root: Path, files: dict[str, dict[str, Any]], mode: str | None = None) -> tuple[int, dict[str, Any], str]:
        root.mkdir(parents=True, exist_ok=True)
        oj, om = root / "out" / "a.json", root / "out" / "a.md"
        cmd = [sys.executable, "-W", "error", str(SCRIPT_PATH)]
        for flag, obj in files.items():
            fp = root / f"{flag.lstrip('-')}.json"
            fp.write_text(json.dumps(obj, ensure_ascii=False), encoding="utf-8")
            cmd.extend([flag, str(fp)])
        if mode:
            cmd.extend(["--mode", mode])
        cmd.extend(["--out-json", str(oj), "--out-md", str(om)])
        proc = subprocess.run(cmd, capture_output=True, text=True, check=False)
        return proc.returncode, (json.loads(oj.read_text("utf-8")) if oj.is_file() else {}), (om.read_text("utf-8") if om.is_file() else "")

    def test_01_offline_ci_passes_cg0_to_cg3_with_overall_ready_false(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            rc, audit, md = self._cli(Path(tmp), {"--offline-receipt": make_offline(), "--scale-10m-receipt": make_10m()}, "offline_ci")
        self.assertEqual((rc, audit["offlineMechanismReady"], audit["overallReleaseReady"]), (0, True, False))
        for gid in ("CG0", "CG1", "CG2", "CG3"):
            self.assertEqual(audit["gates"][gid]["status"], "PASS")
        self.assertEqual(audit["gates"]["CG4"]["status"], "PENDING_EXTERNAL_RESOURCE")
        self.assertEqual(audit["gates"]["CG5"]["status"], "PENDING_LIVE_THREE_ARM_ACCEPTANCE")
        self.assertIn("**正式版可放行 (`overallReleaseReady`)**: `false`", md)

    def test_02_full_release_rejects_when_cg4_or_cg5_missing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            rc1, a1, _ = self._cli(Path(tmp) / "a", {"--offline-receipt": make_offline()})
            rc2, a2, _ = self._cli(Path(tmp) / "b", {"--offline-receipt": make_offline(), "--scale-100m-receipt": make_100m(), "--unsealed-qa-receipt": make_qa()}, "full_release")
        self.assertEqual((rc1, a1["overallReleaseReady"], a1["blockingGates"]), (2, False, ["CG4", "CG5"]))
        self.assertEqual((rc2, a2["overallReleaseReady"], a2["blockingGates"]), (2, False, ["CG5"]))

    def test_03_forged_offline_task_level_claim_fails_cg0(self) -> None:
        forged = make_offline()
        forged["taskLevelImprovementClaimed"] = True
        with tempfile.TemporaryDirectory() as tmp:
            rc, audit, _ = self._cli(Path(tmp), {"--offline-receipt": forged}, "offline_ci")
        self.assertEqual((rc, audit["gates"]["CG0"]["status"]), (2, "FAIL"))
        s10 = make_10m()
        s10["taskLevelImprovementClaimed"] = True
        self.assertEqual(AUDITOR.evaluate_v068_gates(make_offline(), scale_10m_receipt=s10, mode="offline_ci")["gates"]["CG0"]["status"], "FAIL")

    def test_04_blocked_insufficient_ram_cannot_pass_cg4(self) -> None:
        low_ram = {"status": "blocked_insufficient_ram", "preset": "100m", "detectedRamGiB": 32.0, "requiredContextCoverageRate": 0}
        with tempfile.TemporaryDirectory() as tmp:
            rc, audit, _ = self._cli(Path(tmp), {"--offline-receipt": make_offline(), "--unsealed-qa-receipt": make_qa(), "--scale-100m-receipt": low_ram, "--three-arm-receipt": make_3arm()}, "full_release")
        self.assertEqual((rc, audit["gates"]["CG4"]["status"], audit["overallReleaseReady"]), (2, "PENDING_EXTERNAL_RESOURCE", False))

    def test_05_dev_task_calibration_cannot_pass_cg5(self) -> None:
        cal = make_3arm()
        cal["evaluationTier"] = "dev_task_calibration"
        cal["taskLevelImprovementClaimed"] = False
        with tempfile.TemporaryDirectory() as tmp:
            rc, audit, _ = self._cli(Path(tmp), {"--offline-receipt": make_offline(), "--unsealed-qa-receipt": make_qa(), "--scale-100m-receipt": make_100m(), "--three-arm-receipt": cal}, "full_release")
        self.assertEqual((rc, audit["gates"]["CG5"]["status"], audit["overallReleaseReady"]), (2, "PENDING_LIVE_THREE_ARM_ACCEPTANCE", False))

    def test_06_full_release_passes_when_cg0_to_cg5_all_ready(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            rc, audit, md = self._cli(
                Path(tmp),
                {"--offline-receipt": make_offline(), "--scale-10m-receipt": make_10m(), "--scale-100m-receipt": make_100m(), "--unsealed-qa-receipt": make_qa(), "--three-arm-receipt": make_3arm()},
                "full_release",
            )
        self.assertEqual((rc, audit["overallReleaseReady"]), (0, True))
        for gid in ("CG0", "CG1", "CG2", "CG3", "CG4", "CG5"):
            self.assertEqual(audit["gates"][gid]["status"], "PASS")
        self.assertIn("**正式版可放行 (`overallReleaseReady`)**: `true`", md)

    def test_07_mechanism_regressions_and_bool_spoofing_rejected(self) -> None:
        bad1 = make_offline()
        bad1["contextMechanisms"]["compactionContinuity"]["checkpoints"][-1]["memexV068"]["pinnedCardsInStore"] = 4
        self.assertEqual(AUDITOR.evaluate_v068_gates(bad1, mode="offline_ci")["gates"]["CG1"]["status"], "FAIL")

        spoof = copy.deepcopy(make_offline())
        spoof["contextMechanisms"]["epistemicGrounding"]["conflictBothSidesPreservedRate"] = True
        self.assertEqual(AUDITOR.evaluate_v068_gates(spoof, mode="offline_ci")["gates"]["CG2"]["status"], "FAIL")

        bad3 = make_offline()
        bad3["componentPerformance"]["materializeP95Ms"] = 88.78
        self.assertEqual(AUDITOR.evaluate_v068_gates(bad3, mode="offline_ci")["gates"]["CG3"]["status"], "FAIL")

    def test_08_schema_mismatch_and_three_arm_defects_rejected(self) -> None:
        bad = make_3arm()
        bad["schemaVersion"] = "memex-extra-context-goals-v0.9"
        bad["taskGoals"]["armsExecuted"] = ["A_host_native_compaction", "B_session_l2_extra_context"]
        del bad["taskGoals"]["byArm"]["C_session_l2_plus_project_l3"]
        bad["taskGoals"]["completedN"] = 20
        res = AUDITOR.evaluate_v068_gates(make_offline(), scale_100m_receipt=make_100m(), unsealed_qa_receipt=make_qa(), three_arm_receipt=bad, mode="full_release")
        self.assertEqual((res["gates"]["CG0"]["status"], res["gates"]["CG5"]["status"]), ("FAIL", "FAIL"))

    def test_09_mr08_rejects_task_unit_for_collaboration_and_fastest_only_cost_or_missing_quality_gate(self) -> None:
        bad_unit = make_3arm()
        bad_unit["taskGoals"]["statisticalUnit"] = "task"
        r1 = AUDITOR.evaluate_v068_gates(make_offline(), scale_100m_receipt=make_100m(), unsealed_qa_receipt=make_qa(), three_arm_receipt=bad_unit, mode="full_release")
        self.assertEqual(r1["gates"]["CG5"]["status"], "FAIL")

        bad_cost = make_3arm()
        bad_cost["taskGoals"]["costAccounting"] = {"aggregationScope": "fastest_conversation_only"}
        r2 = AUDITOR.evaluate_v068_gates(make_offline(), scale_100m_receipt=make_100m(), unsealed_qa_receipt=make_qa(), three_arm_receipt=bad_cost, mode="full_release")
        self.assertEqual(r2["gates"]["CG5"]["status"], "FAIL")

        bad_quality = make_3arm()
        bad_quality["taskGoals"]["unifiedQualityGateRequired"] = False
        r3 = AUDITOR.evaluate_v068_gates(make_offline(), scale_100m_receipt=make_100m(), unsealed_qa_receipt=make_qa(), three_arm_receipt=bad_quality, mode="full_release")
        self.assertEqual(r3["gates"]["CG5"]["status"], "FAIL")


_EXT_KIT_SPEC = importlib.util.spec_from_file_location("test_v068_external_kit", Path(__file__).with_name("test-v068-external-kit.py"))
assert _EXT_KIT_SPEC and _EXT_KIT_SPEC.loader
_EXT_KIT_MOD = importlib.util.module_from_spec(_EXT_KIT_SPEC)
_EXT_KIT_SPEC.loader.exec_module(_EXT_KIT_MOD)
TestV068ExternalKit = _EXT_KIT_MOD.TestV068ExternalKit


if __name__ == "__main__":
    unittest.main(verbosity=2)
