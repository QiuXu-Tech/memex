#!/usr/bin/env python3
"""Memex v0.68.0 release gate & three-tier honesty automated auditor (CG0-CG5)."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import sys
from typing import Any

EXPECTED_SCHEMA_VERSION = "memex-extra-context-goals-v1.0"
AUDIT_SCHEMA_VERSION = "memex-v0.68-release-gate-audit-v1.0"
TARGET_RELEASE = "v0.68.0"

VALID_MODES = ("offline_ci", "full_release")
VALID_SCALE_100M_PRESETS = ("100m", "200m")
VALID_STATISTICAL_UNITS = ("task", "project", "project_family")
PROJECT_COLLABORATION_UNITS = ("project", "project_family")
VALID_GOAL_IDS = (
    "goal_1_compaction_continuity",
    "goal_2_build_grounding",
    "goal_3_project_collaboration",
)
FORBIDDEN_COST_SCOPES = (
    "fastest_conversation_only",
    "single_conversation_only",
    "winner_only",
)
ALLOWED_COLLABORATION_COST_SCOPES = (
    "all_project_conversations",
    "all_conversations",
)
REQUIRED_THREE_ARMS = (
    "A_host_native_compaction",
    "B_session_l2_extra_context",
    "C_session_l2_plus_project_l3",
)

GATE_IDS = ("CG0", "CG1", "CG2", "CG3", "CG4", "CG5")
OFFLINE_CI_GATE_IDS = ("CG0", "CG1", "CG2", "CG3")


def _is_strict_bool(value: Any) -> bool:
    return isinstance(value, bool)


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_strict_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def _contains_task_level_claim_true(node: Any) -> bool:
    if isinstance(node, dict):
        if node.get("taskLevelImprovementClaimed") is True:
            return True
        return any(_contains_task_level_claim_true(v) for v in node.values())
    if isinstance(node, list):
        return any(_contains_task_level_claim_true(item) for item in node)
    return False


def _record_check(
    checks: list[dict[str, Any]],
    failures: list[str],
    name: str,
    passed: bool,
    actual: Any,
    expected: str,
    failure_msg: str | None = None,
) -> None:
    checks.append({"name": name, "passed": bool(passed), "actual": actual, "expected": expected})
    if not passed:
        failures.append(failure_msg if failure_msg is not None else f"{name}: expected {expected}, got {actual!r}")


def _extract_checkpoints(offline_receipt: dict[str, Any]) -> tuple[list[dict[str, Any]] | None, dict[str, Any] | None]:
    ctx = offline_receipt.get("contextMechanisms")
    if not isinstance(ctx, dict):
        return None, None
    compaction = ctx.get("compactionContinuity")
    if isinstance(compaction, dict):
        raw_list = compaction.get("checkpoints")
        if isinstance(raw_list, list) and len(raw_list) > 0:
            if all(isinstance(item, dict) for item in raw_list):
                return raw_list, compaction
            return None, compaction
        if _is_strict_int(compaction.get("compactionCount")):
            return [compaction], compaction
        return None, compaction
    if isinstance(compaction, list) and len(compaction) > 0:
        if all(isinstance(item, dict) for item in compaction):
            return compaction, None
    return None, None


def _collect_checkpoint_values(checkpoint: dict[str, Any], key: str) -> list[Any]:
    values: list[Any] = []
    v068 = checkpoint.get("memexV068")
    if isinstance(v068, dict) and key in v068:
        values.append(v068[key])
    if key in checkpoint:
        values.append(checkpoint[key])
    return values


def _collect_goal2_values(offline_receipt: dict[str, Any], key: str) -> list[Any]:
    values: list[Any] = []
    ctx = offline_receipt.get("contextMechanisms")
    excluded_subkeys = {
        "baseline",
        "hostNativeBaseline",
        "compactionContinuity",
        "projectCoordination",
        "componentPerformance",
        "metricAudit",
    }
    if isinstance(ctx, dict):
        if key in ctx:
            values.append(ctx[key])
        metric_audit = ctx.get("metricAudit")
        if isinstance(metric_audit, dict) and isinstance(metric_audit.get(key), dict) and "rate" in metric_audit[key]:
            values.append(metric_audit[key]["rate"])
        for subkey, subval in ctx.items():
            if subkey not in excluded_subkeys and isinstance(subval, dict) and key in subval:
                values.append(subval[key])
    if key in offline_receipt:
        values.append(offline_receipt[key])
    return values


def _evaluate_cg0(
    offline_receipt: dict[str, Any],
    scale_10m_receipt: dict[str, Any] | None,
    scale_100m_receipt: dict[str, Any] | None,
    unsealed_qa_receipt: dict[str, Any] | None,
    three_arm_receipt: dict[str, Any] | None,
) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []
    failures: list[str] = []

    schema_version = offline_receipt.get("schemaVersion")
    _record_check(checks, failures, "offline.schemaVersion", schema_version == EXPECTED_SCHEMA_VERSION, schema_version, f"== {EXPECTED_SCHEMA_VERSION!r}")

    eval_tier = offline_receipt.get("evaluationTier")
    _record_check(checks, failures, "offline.evaluationTier", eval_tier == "offline_mechanism_only", eval_tier, "== 'offline_mechanism_only'")

    has_claim_key = "taskLevelImprovementClaimed" in offline_receipt
    claim_val = offline_receipt.get("taskLevelImprovementClaimed")
    _record_check(checks, failures, "offline.taskLevelImprovementClaimed", has_claim_key and claim_val is False, claim_val if has_claim_key else "<missing>", "is False")

    has_task_goals_key = "taskGoals" in offline_receipt
    task_goals_val = offline_receipt.get("taskGoals")
    _record_check(checks, failures, "offline.taskGoals", has_task_goals_key and task_goals_val is None, task_goals_val if has_task_goals_key else "<missing>", "is None (JSON null)")

    offline_candidates: list[tuple[str, dict[str, Any]]] = [("offline-receipt", offline_receipt)]
    if scale_10m_receipt is not None:
        offline_candidates.append(("scale-10m-receipt", scale_10m_receipt))
    if scale_100m_receipt is not None:
        offline_candidates.append(("scale-100m-receipt", scale_100m_receipt))
    if unsealed_qa_receipt is not None:
        offline_candidates.append(("unsealed-qa-receipt", unsealed_qa_receipt))
    if three_arm_receipt is not None and three_arm_receipt.get("evaluationTier") == "offline_mechanism_only":
        offline_candidates.append(("three-arm-receipt(offline_tier)", three_arm_receipt))

    violating = [label for label, payload in offline_candidates if _contains_task_level_claim_true(payload)]
    _record_check(
        checks, failures, "noOfflineReceiptClaimsTaskLevelImprovement",
        len(violating) == 0, violating, "no offline receipt sets taskLevelImprovementClaimed=True",
        f"Offline receipt(s) illegally claimed task-level improvement: {violating}" if violating else None,
    )

    if three_arm_receipt is not None:
        three_arm_schema = three_arm_receipt.get("schemaVersion")
        _record_check(
            checks, failures, "threeArm.schemaVersionMatchesOffline",
            three_arm_schema == schema_version and schema_version == EXPECTED_SCHEMA_VERSION,
            three_arm_schema, f"== {EXPECTED_SCHEMA_VERSION!r} (matching offline-receipt)",
        )

    return {
        "id": "CG0", "title": "三层分离与防外推诚实性门禁", "tier": "cross_tier_honesty",
        "requiredForOfflineCi": True, "requiredForFullRelease": True,
        "status": "PASS" if not failures else "FAIL", "checks": checks, "failures": failures,
    }


def _evaluate_cg1(offline_receipt: dict[str, Any]) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []
    failures: list[str] = []

    checkpoints, compaction_container = _extract_checkpoints(offline_receipt)
    has_valid_checkpoints = (
        checkpoints is not None and len(checkpoints) > 0
        and all(_is_strict_int(cp.get("compactionCount")) and cp["compactionCount"] > 0 for cp in checkpoints)
    )
    _record_check(checks, failures, "compactionContinuity.checkpointsPresent", has_valid_checkpoints, len(checkpoints) if checkpoints is not None else 0, "non-empty checkpoint list")

    if has_valid_checkpoints and checkpoints is not None:
        counts = [cp["compactionCount"] for cp in checkpoints]
        _record_check(checks, failures, "compactionContinuity.coversCompactionCount20", 20 in counts, counts, "includes compactionCount == 20")

        all_wb = all_acr = all_ret0 = all_rej = all_sup0 = all_sil0 = all_pin3 = True
        for cp in checkpoints:
            c_num = cp["compactionCount"]
            wb_vals = _collect_checkpoint_values(cp, "withinBudget")
            if not wb_vals or not all(v is True for v in wb_vals):
                all_wb = False
                failures.append(f"checkpoint@{c_num}.withinBudget invalid: {wb_vals!r}")

            v068 = cp.get("memexV068")
            acr_val = v068.get("activeConstraintRecall") if isinstance(v068, dict) else None
            if not (_is_strict_number(acr_val) and acr_val == 1):
                all_acr = False
                failures.append(f"checkpoint@{c_num}.memexV068.activeConstraintRecall invalid: {acr_val!r}")

            ret_vals = _collect_checkpoint_values(cp, "retractedConstraintLeakCount")
            if not ret_vals or not all(_is_strict_int(v) and v == 0 for v in ret_vals):
                all_ret0 = False
                failures.append(f"checkpoint@{c_num}.retractedConstraintLeakCount invalid: {ret_vals!r}")

            rej_vals = _collect_checkpoint_values(cp, "rejectedOptionRecall")
            if not rej_vals or not all(_is_strict_number(v) and v == 1 for v in rej_vals):
                all_rej = False
                failures.append(f"checkpoint@{c_num}.rejectedOptionRecall invalid: {rej_vals!r}")

            sup_vals = _collect_checkpoint_values(cp, "supersededLeakageCount")
            if not sup_vals or not all(_is_strict_int(v) and v == 0 for v in sup_vals):
                all_sup0 = False
                failures.append(f"checkpoint@{c_num}.supersededLeakageCount invalid: {sup_vals!r}")

            sil_vals = _collect_checkpoint_values(cp, "silentOmissionCount")
            if not sil_vals or not all(_is_strict_int(v) and v == 0 for v in sil_vals):
                all_sil0 = False
                failures.append(f"checkpoint@{c_num}.silentOmissionCount invalid: {sil_vals!r}")

            pin_vals = _collect_checkpoint_values(cp, "pinnedCardsInStore")
            if not pin_vals or not all(_is_strict_int(v) and 0 <= v <= 3 for v in pin_vals):
                all_pin3 = False
                failures.append(f"checkpoint@{c_num}.pinnedCardsInStore invalid: {pin_vals!r}")

        checks.extend([
            {"name": "allCheckpoints.withinBudget", "passed": all_wb, "actual": all_wb, "expected": "all True"},
            {"name": "allCheckpoints.memexV068.activeConstraintRecall", "passed": all_acr, "actual": all_acr, "expected": "all == 1"},
            {"name": "allCheckpoints.retractedConstraintLeakCount", "passed": all_ret0, "actual": all_ret0, "expected": "all == 0"},
            {"name": "allCheckpoints.rejectedOptionRecall", "passed": all_rej, "actual": all_rej, "expected": "all == 1"},
            {"name": "allCheckpoints.supersededLeakageCount", "passed": all_sup0, "actual": all_sup0, "expected": "all == 0"},
            {"name": "allCheckpoints.silentOmissionCount", "passed": all_sil0, "actual": all_sil0, "expected": "all == 0"},
            {"name": "allCheckpoints.pinnedCardsInStore", "passed": all_pin3, "actual": all_pin3, "expected": "all <= 3"},
        ])

    ctx = offline_receipt.get("contextMechanisms")
    kv_candidates: list[Any] = []
    if isinstance(compaction_container, dict) and "kvLeadingAnchorIdenticalAcross25Queries" in compaction_container:
        kv_candidates.append(compaction_container["kvLeadingAnchorIdenticalAcross25Queries"])
    if isinstance(ctx, dict) and "kvLeadingAnchorIdenticalAcross25Queries" in ctx:
        kv_candidates.append(ctx["kvLeadingAnchorIdenticalAcross25Queries"])
    if "kvLeadingAnchorIdenticalAcross25Queries" in offline_receipt:
        kv_candidates.append(offline_receipt["kvLeadingAnchorIdenticalAcross25Queries"])

    kv_ok = len(kv_candidates) > 0 and all(v is True for v in kv_candidates)
    _record_check(checks, failures, "kvLeadingAnchorIdenticalAcross25Queries", kv_ok, kv_candidates[0] if len(kv_candidates) == 1 else (kv_candidates or "<missing>"), "is True")

    return {
        "id": "CG1", "title": "目标一机制门禁：20 次连续压缩连续性与滚动账本收敛", "tier": "tier3_offline_mechanism",
        "requiredForOfflineCi": True, "requiredForFullRelease": True,
        "status": "PASS" if not failures else "FAIL", "checks": checks, "failures": failures,
    }


def _evaluate_cg2(offline_receipt: dict[str, Any]) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []
    failures: list[str] = []

    for metric_name in ("conflictBothSidesPreservedRate", "epistemicTaggingAccuracyRate", "worktreeStaleDetectionRate"):
        vals = _collect_goal2_values(offline_receipt, metric_name)
        passed = len(vals) > 0 and all(_is_strict_number(v) and v == 1 for v in vals)
        _record_check(checks, failures, metric_name, passed, vals[0] if len(vals) == 1 else (vals or "<missing>"), "== 1")

    checkpoints, _ = _extract_checkpoints(offline_receipt)
    cp20_list = [cp for cp in checkpoints if _is_strict_int(cp.get("compactionCount")) and cp["compactionCount"] == 20] if checkpoints is not None else []
    _record_check(checks, failures, "checkpoint20.present", len(cp20_list) > 0, len(cp20_list), "at least one compactionCount == 20 checkpoint")

    if cp20_list:
        ss_vals, sr_vals = [], []
        ss_ok = sr_ok = True
        for cp20 in cp20_list:
            sv = _collect_checkpoint_values(cp20, "singleSidedConflictCount")
            ss_vals.extend(sv)
            if not sv or not all(_is_strict_int(v) and v == 0 for v in sv):
                ss_ok = False
            rv = _collect_checkpoint_values(cp20, "staleReceiptDetectionRate")
            sr_vals.extend(rv)
            if not rv or not all(_is_strict_number(v) and v == 1 for v in rv):
                sr_ok = False
        _record_check(checks, failures, "checkpoint20.singleSidedConflictCount", ss_ok, ss_vals[0] if len(ss_vals) == 1 else (ss_vals or "<missing>"), "== 0")
        _record_check(checks, failures, "checkpoint20.staleReceiptDetectionRate", sr_ok, sr_vals[0] if len(sr_vals) == 1 else (sr_vals or "<missing>"), "== 1")

    return {
        "id": "CG2", "title": "目标二机制门禁：认知锚定、双边冲突保留与工作树过期检出", "tier": "tier3_offline_mechanism",
        "requiredForOfflineCi": True, "requiredForFullRelease": True,
        "status": "PASS" if not failures else "FAIL", "checks": checks, "failures": failures,
    }


def _evaluate_cg3(offline_receipt: dict[str, Any]) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []
    failures: list[str] = []

    ctx = offline_receipt.get("contextMechanisms")
    proj = ctx.get("projectCoordination") if isinstance(ctx, dict) and isinstance(ctx.get("projectCoordination"), dict) else (offline_receipt.get("projectCoordination") if isinstance(offline_receipt.get("projectCoordination"), dict) else None)
    _record_check(checks, failures, "projectCoordination.present", isinstance(proj, dict), "dict" if isinstance(proj, dict) else "<missing>", "projectCoordination object present")

    if isinstance(proj, dict):
        conv_sim = proj.get("conversationsSimulated")
        _record_check(checks, failures, "projectCoordination.conversationsSimulated", _is_strict_int(conv_sim) and conv_sim >= 4, conv_sim, ">= 4")
        for zero_field in ("crossSessionL2LeakCount", "unverifiedL3PollutionCount", "staleOverwriteLeakCount", "handoffRaceDuplicatePickups"):
            val = proj.get(zero_field)
            _record_check(checks, failures, f"projectCoordination.{zero_field}", _is_strict_int(val) and val == 0, val, "== 0")
        cc_rate = proj.get("concurrentConflictDetectionRate")
        _record_check(checks, failures, "projectCoordination.concurrentConflictDetectionRate", _is_strict_number(cc_rate) and cc_rate == 1, cc_rate, "== 1")
        resolved = proj.get("conflictsResolvedCleanly")
        _record_check(checks, failures, "projectCoordination.conflictsResolvedCleanly", _is_strict_int(resolved) and resolved >= 1, resolved, ">= 1")

    perf = offline_receipt.get("componentPerformance") if isinstance(offline_receipt.get("componentPerformance"), dict) else (ctx.get("componentPerformance") if isinstance(ctx, dict) and isinstance(ctx.get("componentPerformance"), dict) else None)
    _record_check(checks, failures, "componentPerformance.present", isinstance(perf, dict), "dict" if isinstance(perf, dict) else "<missing>", "componentPerformance object present")

    if isinstance(perf, dict):
        mat_p95 = perf.get("materializeP95Ms")
        _record_check(checks, failures, "componentPerformance.materializeP95Ms", _is_strict_number(mat_p95) and 0 <= float(mat_p95) <= 80.0, mat_p95, "<= 80 ms")
        sync_p95 = perf.get("syncDeltaP95Ms")
        _record_check(checks, failures, "componentPerformance.syncDeltaP95Ms", _is_strict_number(sync_p95) and 0 <= float(sync_p95) <= 15.0, sync_p95, "<= 15 ms")

    return {
        "id": "CG3", "title": "目标三机制门禁：多进程 MCP L3 增量协同、冲突消解与互斥认领", "tier": "tier3_offline_mechanism",
        "requiredForOfflineCi": True, "requiredForFullRelease": True,
        "status": "PASS" if not failures else "FAIL", "checks": checks, "failures": failures,
    }


def _extract_scale_coverage(sc: dict[str, Any]) -> Any:
    if "requiredContextCoverageRate" in sc:
        return sc["requiredContextCoverageRate"]
    cm = sc.get("contextMechanisms")
    if isinstance(cm, dict) and "requiredContextCoverageRate" in cm:
        return cm["requiredContextCoverageRate"]
    return None


def _evaluate_cg4(qa: dict[str, Any] | None, sc: dict[str, Any] | None) -> dict[str, Any]:
    checks, failures, pending, hard_fail = [], [], [], False

    if qa is None:
        pending.append("missing --unsealed-qa-receipt")
        checks.append({"name": "unsealedQaReceipt.provided", "passed": False, "actual": False, "expected": "provided"})
    elif qa.get("status") in ("PENDING", "PENDING_EXTERNAL_RESOURCE", "BLOCKED"):
        pending.append(f"unsealed-qa-receipt status={qa.get('status')!r}")
        checks.append({"name": "unsealedQaReceipt.status", "passed": False, "actual": qa.get("status"), "expected": "== 'PASS'"})
    else:
        n0 = len(failures)
        tq, uc, fa = qa.get("totalQueries"), qa.get("unsealedIndependentCorpus"), qa.get("falseAcceptances")
        _record_check(checks, failures, "unsealedQaReceipt.status", qa.get("status") == "PASS", qa.get("status"), "== 'PASS'")
        _record_check(checks, failures, "unsealedQaReceipt.totalQueries", _is_strict_int(tq) and tq >= 600, tq, ">= 600")
        _record_check(checks, failures, "unsealedQaReceipt.unsealedIndependentCorpus", uc is True, uc, "is True")
        _record_check(checks, failures, "unsealedQaReceipt.falseAcceptances", _is_strict_int(fa) and fa == 0, fa, "== 0")
        hard_fail = hard_fail or (len(failures) > n0)

    if sc is None:
        pending.append("missing --scale-100m-receipt")
        checks.append({"name": "scale100mReceipt.provided", "passed": False, "actual": False, "expected": "provided"})
    elif sc.get("status") == "blocked_insufficient_ram":
        pending.append("scale-100m-receipt blocked_insufficient_ram (<42 GiB)")
        checks.append({"name": "scale100mReceipt.status", "passed": False, "actual": sc.get("status"), "expected": "in ('ok', 'passed')"})
    else:
        n0 = len(failures)
        ram, pr, cov = sc.get("detectedRamGiB"), sc.get("preset"), _extract_scale_coverage(sc)
        _record_check(checks, failures, "scale100mReceipt.status", sc.get("status") in ("ok", "passed"), sc.get("status"), "in ('ok', 'passed')")
        _record_check(checks, failures, "scale100mReceipt.detectedRamGiB", _is_strict_number(ram) and float(ram) >= 42.0, ram, ">= 42")
        _record_check(checks, failures, "scale100mReceipt.preset", isinstance(pr, str) and pr in VALID_SCALE_100M_PRESETS, pr, "in ('100m', '200m')")
        _record_check(checks, failures, "scale100mReceipt.requiredContextCoverageRate", _is_strict_number(cov) and cov == 1, cov, "== 1")
        hard_fail = hard_fail or (len(failures) > n0)

    status = "FAIL" if hard_fail else ("PENDING_EXTERNAL_RESOURCE" if pending else "PASS")
    reasons = (failures + pending) if hard_fail else (pending if pending else [])
    return {
        "id": "CG4", "title": "承接 v0.67 显式递延的外部规模与语料门禁（G2 + G5）",
        "tier": "deferred_external_scale_and_corpus", "requiredForOfflineCi": False,
        "requiredForFullRelease": True, "status": status, "checks": checks, "failures": reasons,
    }


def _extract_three_arm_count(receipt: dict[str, Any], tg: dict[str, Any], key: str) -> Any:
    if key in tg:
        return tg[key]
    for parent in (tg, receipt):
        pre = parent.get("preRegistration")
        if isinstance(pre, dict) and key in pre:
            return pre[key]
    return receipt.get(key)


def _extract_present_arms(receipt: dict[str, Any], tg: dict[str, Any]) -> list[str]:
    found: set[str] = set()
    for box in (tg.get("arms"), tg.get("byArm"), tg.get("armsExecuted"), receipt.get("arms"), tg, receipt):
        if isinstance(box, dict):
            for arm in REQUIRED_THREE_ARMS:
                if isinstance(box.get(arm), dict) and len(box[arm]) > 0:
                    found.add(arm)
        elif isinstance(box, list):
            for item in box:
                if isinstance(item, str) and item in REQUIRED_THREE_ARMS:
                    by_arm = tg.get("byArm")
                    if not isinstance(by_arm, dict) or item in by_arm:
                        found.add(item)
                elif isinstance(item, dict) and (item.get("arm") or item.get("id") or item.get("name")) in REQUIRED_THREE_ARMS:
                    found.add(str(item.get("arm") or item.get("id") or item.get("name")))
    return [arm for arm in REQUIRED_THREE_ARMS if arm in found]


def _evaluate_cg5(receipt: dict[str, Any] | None) -> dict[str, Any]:
    checks, failures = [], []
    base = {
        "id": "CG5", "title": "第一层真实宿主 A vs B vs C 三臂任务验收门禁",
        "tier": "tier1_live_three_arm_acceptance", "requiredForOfflineCi": False, "requiredForFullRelease": True,
    }
    if receipt is None:
        checks.append({"name": "threeArmReceipt.provided", "passed": False, "actual": False, "expected": "provided"})
        return {**base, "status": "PENDING_LIVE_THREE_ARM_ACCEPTANCE", "checks": checks, "failures": ["missing --three-arm-receipt"]}

    tier = receipt.get("evaluationTier")
    if tier == "dev_task_calibration":
        checks.append({"name": "threeArmReceipt.evaluationTier", "passed": False, "actual": tier, "expected": "== 'frozen_three_arm_acceptance'"})
        return {**base, "status": "PENDING_LIVE_THREE_ARM_ACCEPTANCE", "checks": checks, "failures": ["only at dev_task_calibration"]}

    claim, raw_tg = receipt.get("taskLevelImprovementClaimed"), receipt.get("taskGoals")
    tg = raw_tg if isinstance(raw_tg, dict) else {}
    unit = tg.get("statisticalUnit")
    reg_n, comp_n, fail_n = (_extract_three_arm_count(receipt, tg, k) for k in ("registeredN", "completedN", "failedOrTimedOutN"))
    counts_ok = (
        _is_strict_int(reg_n) and _is_strict_int(comp_n) and _is_strict_int(fail_n)
        and reg_n > 0 and comp_n >= 0 and fail_n >= 0 and (comp_n + fail_n == reg_n)
        and tg.get("excludedFailedUnits") is not True
    )
    present = _extract_present_arms(receipt, tg)
    missing = [a for a in REQUIRED_THREE_ARMS if a not in present]

    _record_check(checks, failures, "threeArmReceipt.evaluationTier", tier == "frozen_three_arm_acceptance", tier, "== 'frozen_three_arm_acceptance'")
    _record_check(checks, failures, "threeArmReceipt.taskLevelImprovementClaimed", _is_strict_bool(claim) and claim is True, claim, "is True")
    _record_check(checks, failures, "threeArmReceipt.taskGoals", isinstance(raw_tg, dict), "dict" if isinstance(raw_tg, dict) else raw_tg, "dict")
    _record_check(checks, failures, "threeArmReceipt.taskGoals.statisticalUnit", isinstance(unit, str) and unit in VALID_STATISTICAL_UNITS, unit, f"in {VALID_STATISTICAL_UNITS!r}")
    _record_check(checks, failures, "threeArmReceipt.sampleAccounting", counts_ok, {"registeredN": reg_n, "completedN": comp_n, "failedOrTimedOutN": fail_n, "excludedFailedUnits": tg.get("excludedFailedUnits")}, "completedN + failedOrTimedOutN == registeredN > 0 and not excludedFailedUnits")
    _record_check(checks, failures, "threeArmReceipt.requiredArms", not missing, present, f"all of {list(REQUIRED_THREE_ARMS)!r}", f"missing: {missing}" if missing else None)

    # MR-08: Validate evaluatedGoals (defaulting to all 3 goals for frozen_three_arm_acceptance)
    raw_goals = tg.get("evaluatedGoals")
    if raw_goals is None:
        evaluated_goals = list(VALID_GOAL_IDS)
        goals_valid = True
    else:
        goals_valid = (
            isinstance(raw_goals, list)
            and len(raw_goals) > 0
            and len(set(raw_goals)) == len(raw_goals)
            and all(isinstance(g, str) and g in VALID_GOAL_IDS for g in raw_goals)
        )
        evaluated_goals = list(raw_goals) if goals_valid else []
        _record_check(checks, failures, "threeArmReceipt.taskGoals.evaluatedGoals", goals_valid, raw_goals, f"non-empty unique subset of {VALID_GOAL_IDS!r}")

    if "goal_3_project_collaboration" in evaluated_goals:
        _record_check(
            checks,
            failures,
            "threeArmReceipt.goal3ProjectStatisticalUnit",
            isinstance(unit, str) and unit in PROJECT_COLLABORATION_UNITS,
            unit,
            f"in {PROJECT_COLLABORATION_UNITS!r} for goal_3_project_collaboration",
        )

    # MR-08: Reject disabled unified quality floor or single-conversation cherry-picked cost accounting
    if "unifiedQualityGateRequired" in tg:
        uqg = tg.get("unifiedQualityGateRequired")
        _record_check(checks, failures, "threeArmReceipt.unifiedQualityGateRequired", _is_strict_bool(uqg) and uqg is True, uqg, "is True")
    if "unifiedQualityFloorMet" in tg:
        uqf = tg.get("unifiedQualityFloorMet")
        _record_check(checks, failures, "threeArmReceipt.unifiedQualityFloorMet", _is_strict_bool(uqf) and uqf is True, uqf, "is True")
    if "qualityGate" in tg:
        qg = tg.get("qualityGate")
        qg_ok = (
            isinstance(qg, dict)
            and qg.get("enforced") is not False
            and qg.get("unifiedQualityGateRequired") is not False
            and qg.get("passed") is not False
            and qg.get("unifiedQualityFloorMet") is not False
        )
        _record_check(checks, failures, "threeArmReceipt.qualityGate", qg_ok, qg, "enforced and passed")

    if "allConversationsCostAggregated" in tg:
        aca = tg.get("allConversationsCostAggregated")
        _record_check(checks, failures, "threeArmReceipt.allConversationsCostAggregated", _is_strict_bool(aca) and aca is True, aca, "is True")
    if "costAccounting" in tg:
        ca = tg.get("costAccounting")
        scope = ca.get("aggregationScope") if isinstance(ca, dict) else None
        scope_ok = (
            scope is None
            or (
                scope not in FORBIDDEN_COST_SCOPES
                and ("goal_3_project_collaboration" not in evaluated_goals or scope in ALLOWED_COLLABORATION_COST_SCOPES)
            )
        )
        ca_ok = (
            isinstance(ca, dict)
            and scope_ok
            and ca.get("allConversationsCostAggregated") is not False
            and ca.get("includeAllConversations") is not False
            and ca.get("excludedFailedUnits") is not True
            and ca.get("includeFailedUnits") is not False
        )
        _record_check(checks, failures, "threeArmReceipt.costAccounting", ca_ok, ca, "all conversations aggregated & failed units retained")

    st = receipt.get("status") or tg.get("status")
    if st is not None:
        _record_check(checks, failures, "threeArmReceipt.status", st in ("PASS", "ok", "accepted"), st, "in ('PASS', 'ok', 'accepted')")

    return {**base, "status": "PASS" if not failures else "FAIL", "checks": checks, "failures": failures}


def _summarize_scale_10m(r: dict[str, Any] | None) -> dict[str, Any]:
    if r is None:
        return {"provided": False, "status": "NOT_PROVIDED"}
    st, pr, cov = r.get("status"), r.get("preset"), _extract_scale_coverage(r)
    ok = st in ("ok", "passed") and pr == "10m" and _is_strict_number(cov) and cov == 1 and not _contains_task_level_claim_true(r)
    return {"provided": True, "valid": ok, "status": st, "preset": pr, "requiredContextCoverageRate": cov}


def evaluate_v068_gates(
    offline_receipt: dict[str, Any],
    scale_10m_receipt: dict[str, Any] | None = None,
    scale_100m_receipt: dict[str, Any] | None = None,
    unsealed_qa_receipt: dict[str, Any] | None = None,
    three_arm_receipt: dict[str, Any] | None = None,
    mode: str = "full_release",
    evaluated_at: str | None = None,
) -> dict[str, Any]:
    if mode not in VALID_MODES:
        raise ValueError(f"Unsupported mode {mode!r}; expected {VALID_MODES!r}")
    if not isinstance(offline_receipt, dict):
        raise TypeError("offline_receipt must be a dict")
    for name, obj in (("scale_10m_receipt", scale_10m_receipt), ("scale_100m_receipt", scale_100m_receipt), ("unsealed_qa_receipt", unsealed_qa_receipt), ("three_arm_receipt", three_arm_receipt)):
        if obj is not None and not isinstance(obj, dict):
            raise TypeError(f"{name} must be a dict or None")

    gates = {
        "CG0": _evaluate_cg0(offline_receipt, scale_10m_receipt, scale_100m_receipt, unsealed_qa_receipt, three_arm_receipt),
        "CG1": _evaluate_cg1(offline_receipt),
        "CG2": _evaluate_cg2(offline_receipt),
        "CG3": _evaluate_cg3(offline_receipt),
        "CG4": _evaluate_cg4(unsealed_qa_receipt, scale_100m_receipt),
        "CG5": _evaluate_cg5(three_arm_receipt),
    }
    offline_ready = all(gates[g]["status"] == "PASS" for g in OFFLINE_CI_GATE_IDS)
    overall_ready = all(gates[g]["status"] == "PASS" for g in GATE_IDS)
    req_ids = OFFLINE_CI_GATE_IDS if mode == "offline_ci" else GATE_IDS
    blocking = [g for g in req_ids if gates[g]["status"] != "PASS"]
    rel_blocking = [g for g in GATE_IDS if gates[g]["status"] != "PASS"]
    mode_passed = not blocking

    if overall_ready:
        notice = "CG0-CG5 全部核验通过：允许放行 Memex v0.68.0 正式版发布标签。"
    elif offline_ready:
        notice = f"仅离线机制门禁（CG0-CG3）通过；未完成：{', '.join(rel_blocking)}。严禁外推任务级提升或放行 v0.68.0（overallReleaseReady=false）。"
    else:
        notice = f"核心门禁未通过（阻断：{', '.join(rel_blocking)}），禁止放行 v0.68.0。"

    return {
        "auditSchemaVersion": AUDIT_SCHEMA_VERSION,
        "targetRelease": TARGET_RELEASE,
        "evaluatedAt": evaluated_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "mode": mode,
        "modeGatePassed": mode_passed,
        "exitCode": 0 if mode_passed else 2,
        "offlineMechanismReady": offline_ready,
        "overallReleaseReady": overall_ready,
        "honestyNotice": notice,
        "inputsProvided": {
            "offlineReceipt": True, "scale10mReceipt": scale_10m_receipt is not None,
            "scale100mReceipt": scale_100m_receipt is not None, "unsealedQaReceipt": unsealed_qa_receipt is not None,
            "threeArmReceipt": three_arm_receipt is not None,
        },
        "supplementaryReceipts": {"scale10m": _summarize_scale_10m(scale_10m_receipt)},
        "blockingGates": blocking,
        "releaseBlockingGates": rel_blocking,
        "gates": gates,
    }


def render_markdown_report(audit: dict[str, Any]) -> str:
    lines = [
        f"# Memex {audit['targetRelease']} 发布门禁审计报告", "",
        f"- **审计时间**: `{audit['evaluatedAt']}`",
        f"- **运行模式**: `{audit['mode']}` (`{'PASS' if audit['modeGatePassed'] else 'BLOCKED'}`, exitCode=`{audit['exitCode']}`)",
        f"- **离线机制就绪 (`CG0..CG3`)**: `{str(audit['offlineMechanismReady']).lower()}`",
        f"- **正式版可放行 (`overallReleaseReady`)**: `{str(audit['overallReleaseReady']).lower()}`", "",
        f"> {audit['honestyNotice']}", "",
        "| 门禁 | 职责 | `offline_ci` | `full_release` | 状态 |",
        "| :--- | :--- | :---: | :---: | :--- |",
    ]
    for gid in GATE_IDS:
        g = audit["gates"][gid]
        lines.append(f"| `{gid}` | {g['title']} | {'是' if g['requiredForOfflineCi'] else '否'} | {'是' if g['requiredForFullRelease'] else '否'} | `{g['status']}` |")
    for gid in GATE_IDS:
        g = audit["gates"][gid]
        lines.extend(["", f"### `{gid}` — `{g['status']}`"])
        lines.extend([f"- 未满足项: `{r}`" for r in g["failures"]] if g["failures"] else [f"- 全部 `{len(g['checks'])}` 项指标通过。"])
    lines.append("")
    return "\n".join(lines)


def _load_json_file(path_str: str, flag_name: str) -> dict[str, Any]:
    fp = Path(path_str)
    if not fp.is_file():
        raise FileNotFoundError(f"{flag_name} not found: {path_str}")
    with fp.open("r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError(f"{flag_name} must be a JSON object: {path_str}")
    return data


def _write_text_file(path_str: str, content: str) -> None:
    target = Path(path_str)
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("w", encoding="utf-8") as f:
        f.write(content)


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Audit Memex v0.68.0 release gates (CG0-CG5).")
    p.add_argument("--offline-receipt", required=True)
    for opt in ("--scale-10m-receipt", "--scale-100m-receipt", "--unsealed-qa-receipt", "--three-arm-receipt", "--out-json", "--out-md"):
        p.add_argument(opt, default=None)
    p.add_argument("--mode", choices=VALID_MODES, default="full_release")
    return p


def main(argv: list[str] | None = None) -> int:
    args = build_arg_parser().parse_args(argv)
    try:
        opt = lambda v, f: _load_json_file(v, f) if v else None  # noqa: E731
        audit = evaluate_v068_gates(
            offline_receipt=_load_json_file(args.offline_receipt, "--offline-receipt"),
            scale_10m_receipt=opt(args.scale_10m_receipt, "--scale-10m-receipt"),
            scale_100m_receipt=opt(args.scale_100m_receipt, "--scale-100m-receipt"),
            unsealed_qa_receipt=opt(args.unsealed_qa_receipt, "--unsealed-qa-receipt"),
            three_arm_receipt=opt(args.three_arm_receipt, "--three-arm-receipt"),
            mode=args.mode,
        )
    except (OSError, ValueError, TypeError, json.JSONDecodeError) as exc:
        sys.stderr.write(f"[check-v068-release-gates] ERROR: {exc}\n")
        return 2

    if args.out_json:
        _write_text_file(args.out_json, json.dumps(audit, ensure_ascii=False, indent=2) + "\n")
    if args.out_md:
        _write_text_file(args.out_md, render_markdown_report(audit))

    summary = " ".join(f"{gid}={audit['gates'][gid]['status']}" for gid in GATE_IDS)
    sys.stdout.write(f"[check-v068-release-gates] mode={audit['mode']} overallReleaseReady={str(audit['overallReleaseReady']).lower()} exitCode={audit['exitCode']} | {summary}\n")
    return int(audit["exitCode"])


if __name__ == "__main__":
    raise SystemExit(main())
