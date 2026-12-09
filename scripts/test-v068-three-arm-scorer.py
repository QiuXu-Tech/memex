#!/usr/bin/env python3
"""Unit tests for Memex v0.68 W4-3 three-arm blinded evaluation scorer."""

from __future__ import annotations

import copy
import hashlib
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from typing import Any, Dict, List

SCORER_PATH = Path(__file__).resolve().parent / "v068-three-arm-scorer.py"
_SPEC = importlib.util.spec_from_file_location("v068_three_arm_scorer", SCORER_PATH)
assert _SPEC is not None and _SPEC.loader is not None
scorer = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = scorer
_SPEC.loader.exec_module(scorer)
ARM_A, ARM_B, ARM_C = scorer.REQUIRED_ARMS
score = scorer.score_three_arm_runs
T_DEV, T_ACC = scorer.VALID_TIERS


def _arm(b: str, s: str, lv: List[str], ct: bool, succ: float, g1: float, g2: float, g3: float, fails: List[Dict[str, Any]], st: str = "completed") -> Dict[str, Any]:
    d: Dict[str, Any] = {
        "status": st, "worktreePath": f"{b}/{s}/wt", "memexRoot": f"{b}/{s}/rt" if ct else None,
        "levels": lv, "contextTools": ct, "failures": fails,
        "metrics": {"taskSuccess": succ, "compactionContinuityScore": g1, "buildGroundingScore": g2, "projectCollaborationEfficiencyScore": g3},
    }
    if ct:
        d["contextMechanisms"] = {k: (0.98 if "l3" in lv else 0.95) for k in scorer.CONTEXT_MECHANISM_KEYS}
        d["componentPerformance"] = {"materializeLatenciesMs": [11.2, 14.0, 17.1], **({"syncDeltaLatenciesMs": [8.4, 10.7, 13.9]} if "l3" in lv else {})}
    return d


def _cohort(n: int = 4) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for i in range(1, n + 1):
        b, st = f"/var/tmp/w43/p{i}", ("timeout" if i == n else "completed")
        out.append({
            "unitId": f"p-{i}", "statisticalUnit": "project", "registeredN": n, "r0BudgetAuthId": "R0-2026-W43-001",
            "arms": {
                ARM_A: _arm(b, "a", [], False, 0.0 if st != "completed" else float(i % 2 == 0), 0.52, 0.60, 0.45, [{"goal": scorer.G1, "code": "dropped_active_constraint", "count": 2}], st=st),
                ARM_B: _arm(b, "b", ["l2"], True, 0.75 if i == 1 else 1.0, 0.90, 0.88, 0.50, [{"goal": scorer.G3, "code": "handoff_blocker_omission", "count": 1}]),
                ARM_C: _arm(b, "c", ["l2", "l3"], True, 1.0, 0.93, 0.91, 0.92, []),
            },
        })
    return out


def _frozen(min_n: int = 4) -> Dict[str, Any]:
    return {
        "r0BudgetAuthId": "R0-2026-W43-001", "minRegisteredN": min_n,
        "allowedStatisticalUnits": ["project", "project_family"],
        "thresholds": {
            "minBvsACompactionContinuityDelta": 0.20, "minBvsABuildGroundingDelta": 0.15,
            "maxBvsAHallucinationRateDelta": -0.15, "minCvsBProjectCollaborationDelta": 0.25,
            "minCvsATaskSuccessRateDelta": 0.25,
            "minContextMechanisms": {k: 0.92 for k in scorer.CONTEXT_MECHANISM_KEYS},
            "maxComponentPerformance": {"materializeP95Ms": 35.0, "syncDeltaP95Ms": 30.0},
        },
    }


class TestV068ThreeArmScorer(unittest.TestCase):
    def _err(self, pat: str, *a: Any, **kw: Any) -> None:
        with self.assertRaisesRegex(ValueError, pat):
            score(*a, **kw)

    def test_01_dev_calibration(self) -> None:
        res = score(_cohort(4), tier=T_DEV)
        self.assertEqual((res["schemaVersion"], res["evaluationTier"], res["taskLevelImprovementClaimed"]), (scorer.SCHEMA_VERSION, T_DEV, False))
        tg = res["taskGoals"]
        self.assertEqual((tg["statisticalUnit"], tg["registeredN"], tg["completedN"], tg["failedOrTimedOutN"]), ("project", 4, 3, 1))
        self.assertEqual(tg["evaluatedGoals"], list(scorer.ALL_GOALS))
        self.assertIs(tg["unifiedQualityGateRequired"], True)
        self.assertIs(tg["allConversationsCostAggregated"], True)
        self.assertEqual(tg["armsExecuted"], list(scorer.REQUIRED_ARMS))
        self.assertAlmostEqual(tg["pairedComparisons"]["B_vs_A"]["compactionContinuityDelta"], 0.38, places=5)
        self.assertAlmostEqual(tg["pairedComparisons"]["C_vs_B"]["projectCollaborationEfficiencyDelta"], 0.42, places=5)
        self.assertTrue(all(0.0 <= res["contextMechanisms"][k] <= 1.0 for k in scorer.CONTEXT_MECHANISM_KEYS))
        self.assertGreater(res["componentPerformance"]["materializeP95Ms"], 0.0)
        self.assertGreater(res["componentPerformance"]["syncDeltaP95Ms"], 0.0)

    def test_02_forbid_dev_claim(self) -> None:
        self._err(T_DEV, _cohort(4), tier=T_DEV, frozen_thresholds=_frozen(4), claim_improvement=True)
        bad = _cohort(2)
        bad[0]["taskLevelImprovementClaimed"] = True
        self._err(T_DEV, bad, tier=T_DEV)

    def test_03_reject_bad_statistical_units(self) -> None:
        for u in ("compaction_checkpoint", "query_replay", "conversation_turn", "single_session_in_project"):
            bad = _cohort(2)
            for r in bad:
                r["statisticalUnit"] = u
            self._err("statisticalUnit", bad, tier=T_DEV)

    def test_04_denominator_conservation(self) -> None:
        runs = _cohort(4)
        self._err("Denominator conservation violated", runs[:-1], tier=T_DEV)
        excl = copy.deepcopy(runs)
        excl[-1]["arms"][ARM_A]["excludedFromDenominator"] = True
        self._err("Denominator conservation violated", excl, tier=T_DEV)
        inf = copy.deepcopy(runs)
        inf[-1]["arms"][ARM_A]["metrics"]["taskSuccess"] = 1.0
        self._err("non-zero taskSuccess", inf, tier=T_DEV)

    def test_05_failure_code_registry(self) -> None:
        bad_code = _cohort(2)
        bad_code[0]["arms"][ARM_A]["failures"].append({"goal": scorer.G1, "code": "invented_amnesia_code", "count": 1})
        self._err("Unregistered failure code", bad_code, tier=T_DEV)

        wrong_goal = _cohort(2)
        wrong_goal[0]["arms"][ARM_B]["failures"].append({"goal": scorer.G2, "code": "dropped_active_constraint", "count": 1})
        self._err("Unregistered failure code", wrong_goal, tier=T_DEV)

    def test_06_worktree_and_root_isolation(self) -> None:
        shared_root = _cohort(2)
        shared_root[0]["arms"][ARM_C]["memexRoot"] = shared_root[0]["arms"][ARM_B]["memexRoot"]
        self._err("memexRoot isolation violated", shared_root, tier=T_DEV)

        mounted_a = _cohort(2)
        mounted_a[0]["arms"][ARM_A]["memexRoot"] = "/var/tmp/w43/illegal-a-root"
        self._err("Arm A must not mount memexRoot", mounted_a, tier=T_DEV)

    def test_07_frozen_acceptance_and_cli_end_to_end(self) -> None:
        runs = _cohort(4)
        ft = _frozen(4)
        ft_bytes = json.dumps(ft, indent=2).encode("utf-8")
        ft_sha = hashlib.sha256(ft_bytes).hexdigest()

        accepted = score(runs, tier=T_ACC, frozen_thresholds=ft, frozen_thresholds_sha256=ft_sha, expected_thresholds_sha256=ft_sha, claim_improvement=True)
        self.assertTrue(accepted["taskLevelImprovementClaimed"])
        self.assertEqual(accepted["acceptanceVerification"]["r0BudgetAuthId"], "R0-2026-W43-001")
        self.assertIs(accepted["taskGoals"]["unifiedQualityGateRequired"], True)
        self.assertIs(accepted["taskGoals"]["allConversationsCostAggregated"], True)

        # Insufficient N fails frozen gate
        unmet = score(runs, tier=T_ACC, frozen_thresholds=_frozen(8), frozen_thresholds_sha256=ft_sha)
        self.assertFalse(unmet["taskLevelImprovementClaimed"])
        self._err("Frozen gates failed", runs, tier=T_ACC, frozen_thresholds=_frozen(8), frozen_thresholds_sha256=ft_sha, claim_improvement=True)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            runs_p, ft_p, oj, om = root / "runs.jsonl", root / "frozen.json", root / "out.json", root / "out.md"
            runs_p.write_text("\n".join(json.dumps(r) for r in runs) + "\n", encoding="utf-8")
            ft_p.write_bytes(ft_bytes)
            proc = subprocess.run(
                [sys.executable, "-W", "error", str(SCORER_PATH), "--runs-jsonl", str(runs_p), "--tier", T_ACC, "--frozen-thresholds", str(ft_p), "--expected-thresholds-sha256", ft_sha, "--evaluated-goals", "G1,G2,G3", "--claim-improvement", "--out-json", str(oj), "--out-md", str(om)],
                capture_output=True, text=True, check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            parsed = json.loads(oj.read_text(encoding="utf-8"))
            self.assertTrue(parsed["taskLevelImprovementClaimed"])
            self.assertEqual(parsed["taskGoals"]["evaluatedGoals"], list(scorer.ALL_GOALS))
            self.assertIn("R0-2026-W43-001", om.read_text(encoding="utf-8"))

    def test_08_mr08_goal3_rejects_task_unit_in_acceptance_and_explicit_g3(self) -> None:
        task_runs = _cohort(4)
        for r in task_runs:
            r["statisticalUnit"] = "task"
        ft_with_task = _frozen(4)
        ft_with_task["allowedStatisticalUnits"] = ["task", "project", "project_family"]
        ft_sha = hashlib.sha256(json.dumps(ft_with_task).encode("utf-8")).hexdigest()

        # Goal 3 in frozen_three_arm_acceptance MUST reject statisticalUnit == "task"
        self._err("project-level statisticalUnit", task_runs, tier=T_ACC, frozen_thresholds=ft_with_task, frozen_thresholds_sha256=ft_sha)
        # Explicit evaluated_goals including G3 also rejects "task"
        self._err("project-level statisticalUnit", task_runs, tier=T_DEV, evaluated_goals=("G1", "G3"))
        # Evaluating only G1, G2 allows "task" statisticalUnit
        g12_res = score(task_runs, tier=T_ACC, frozen_thresholds=ft_with_task, frozen_thresholds_sha256=ft_sha, evaluated_goals=("G1", "G2"))
        self.assertEqual(g12_res["taskGoals"]["evaluatedGoals"], [scorer.G1, scorer.G2])
        self.assertEqual(g12_res["taskGoals"]["statisticalUnit"], "task")

    def test_09_mr08_aggregate_cost_and_quality_floor_enforcement(self) -> None:
        runs = _cohort(4)
        costs = {
            ARM_A: {"totalTokens": 240000, "totalWallClockSec": 1820.5, "totalToolCalls": 96, "conversationsCount": 4, "costScope": "all_participating_conversations", "qualityFloorVerified": True},
            ARM_B: {"totalTokens": 195000, "totalWallClockSec": 1490.0, "totalToolCalls": 78, "conversationsCount": 4, "costScope": "all_participating_conversations", "qualityFloorVerified": True},
            ARM_C: {"totalTokens": 142000, "totalWallClockSec": 1080.0, "totalToolCalls": 58, "conversationsCount": 4, "costScope": "all_participating_conversations", "qualityFloorVerified": True},
        }
        for r in runs:
            for arm_key, cost_payload in costs.items():
                r["arms"][arm_key]["aggregateCost"] = copy.deepcopy(cost_payload)

        scored = score(runs, tier=T_DEV)
        by_arm = scored["taskGoals"]["byArm"]
        self.assertEqual(by_arm[ARM_C]["aggregateCost"]["sumTotalTokens"], 142000 * 4)
        self.assertEqual(by_arm[ARM_C]["aggregateCost"]["sumConversationsCount"], 16)
        self.assertAlmostEqual(scored["taskGoals"]["pairedComparisons"]["C_vs_B"]["aggregateCostDelta"]["totalTokensDelta"], -53000.0, places=3)

        # Reject fastest_conversation_only cherry-picking
        cherry = copy.deepcopy(runs)
        cherry[0]["arms"][ARM_C]["aggregateCost"]["costScope"] = "fastest_conversation_only"
        self._err("fastest_conversation_only", cherry, tier=T_DEV)

        # Reject qualityFloorVerified == False
        unverified = copy.deepcopy(runs)
        unverified[0]["arms"][ARM_C]["qualityFloorVerified"] = False
        self._err("qualityFloorVerified", unverified, tier=T_DEV)

        # Reject unifiedQualityGatePassed == False with non-zero taskSuccess
        fake_pass = copy.deepcopy(runs)
        fake_pass[0]["arms"][ARM_C]["unifiedQualityGatePassed"] = False
        self._err("unifiedQualityGatePassed", fake_pass, tier=T_DEV)


if __name__ == "__main__":
    unittest.main(verbosity=2)
