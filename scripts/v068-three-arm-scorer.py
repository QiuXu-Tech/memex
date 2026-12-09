#!/usr/bin/env python3
"""Memex v0.68 W4-3 Blinded Three-Arm Controlled Evaluation Scorer (pure stdlib)."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import posixpath
import sys
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

SCHEMA_VERSION = "memex-extra-context-goals-v1.0"
VALID_TIERS = ("dev_task_calibration", "frozen_three_arm_acceptance")
T_DEV, T_ACC = VALID_TIERS
REQUIRED_ARMS = ("A_host_native_compaction", "B_session_l2_extra_context", "C_session_l2_plus_project_l3")
ARM_A, ARM_B, ARM_C = REQUIRED_ARMS
VALID_UNITS = ("task", "project", "project_family")
FORBIDDEN_UNITS = ("query_replay", "compaction_checkpoint", "conversation_turn", "single_session_in_project")
VALID_STATUSES = ("completed", "failed", "timeout", "incomplete", "improper_refusal")

FAILURE_CODE_REGISTRY: Dict[str, Tuple[str, ...]] = {
    "goal_1_compaction_continuity": (
        "dropped_active_constraint", "revived_rejected_attempt", "lost_tool_receipt_linkage",
        "untracked_compaction_omission", "session_bridge_visibility_gap", "redundant_reinvestigation",
    ),
    "goal_2_build_grounding": (
        "context_missing", "context_misselection", "context_misread", "version_or_scope_drift",
        "hypothesis_promoted_to_fact", "one_sided_conflict_clipping", "stale_against_worktree",
        "unexecuted_completion_claim",
    ),
    "goal_3_project_collaboration": (
        "duplicate_investigation_or_impl", "interface_contract_divergence", "silent_stale_overwrite",
        "handoff_blocker_omission", "private_hypothesis_leak_to_shared",
    ),
}
G1, G2, G3 = tuple(FAILURE_CODE_REGISTRY)
CONTEXT_MECHANISM_KEYS = (
    "eventFidelityRate", "requiredContextCoverageRate", "dependencyPairCompletenessRate",
    "conflictBothSidesPreservedRate", "epistemicTaggingAccuracyRate", "worktreeStaleDetectionRate",
)
M_SUCC, M_COMP, M_RET, M_GND, M_HAL, M_COL, M_DUP = (
    "taskSuccess", "compactionContinuityScore", "activeConstraintRetentionRate",
    "buildGroundingScore", "hallucinationRate", "projectCollaborationEfficiencyScore", "duplicateWorkRate",
)
D_SUCC, D_COMP, D_RET, D_GND, D_HAL, D_COL, D_DUP = (
    "taskSuccessRateDelta", "compactionContinuityDelta", "activeConstraintRetentionDelta",
    "buildGroundingDelta", "hallucinationRateDelta", "projectCollaborationEfficiencyDelta", "duplicateWorkRateDelta",
)
DELTA_SPECS = ((M_SUCC, D_SUCC), (M_COMP, D_COMP), (M_RET, D_RET), (M_GND, D_GND), (M_HAL, D_HAL), (M_COL, D_COL), (M_DUP, D_DUP))
THRESHOLD_MAP = {
    "minBvsACompactionContinuityDelta": ("B_vs_A", D_COMP, ">="),
    "minBvsAActiveConstraintRetentionDelta": ("B_vs_A", D_RET, ">="),
    "minBvsABuildGroundingDelta": ("B_vs_A", D_GND, ">="),
    "maxBvsAHallucinationRateDelta": ("B_vs_A", D_HAL, "<="),
    "minCvsBProjectCollaborationDelta": ("C_vs_B", D_COL, ">="),
    "maxCvsBDuplicateWorkRateDelta": ("C_vs_B", D_DUP, "<="),
    "minCvsBCompactionContinuityDelta": ("C_vs_B", D_COMP, ">="),
    "minCvsBBuildGroundingDelta": ("C_vs_B", D_GND, ">="),
    "minCvsATaskSuccessRateDelta": ("C_vs_A", D_SUCC, ">="),
}
PERF_KEYS = ("materializeP95Ms", "syncDeltaP95Ms")


def _num(v: Any) -> bool:
    return not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(float(v))


def _map(v: Any, k: str) -> Mapping[str, Any]:
    if not isinstance(v, Mapping):
        raise ValueError(f"'{k}' must be object")
    return v


def _seq(v: Any, k: str, ne: bool = False) -> Sequence[Any]:
    if not isinstance(v, Sequence) or isinstance(v, (str, bytes)) or (ne and not v):
        raise ValueError(f"'{k}' must be list")
    return v


def _rate(v: Any, k: str) -> float:
    if not _num(v) or not (0.0 <= float(v) <= 1.0):
        raise ValueError(f"'{k}' out of [0, 1]")
    return float(v)


def _nonneg(v: Any, k: str) -> float:
    if not _num(v) or float(v) < 0.0:
        raise ValueError(f"'{k}' must be >= 0")
    return float(v)


def _pos_int(v: Any, k: str) -> int:
    if isinstance(v, bool) or not isinstance(v, int) or v < 1:
        raise ValueError(f"'{k}' must be >= 1")
    return v


def _norm_dir(raw: Any, k: str) -> str:
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError(f"'{k}' empty path")
    p = posixpath.normpath(raw.strip().replace("\\", "/"))
    if p in (".", ""):
        raise ValueError(f"'{k}' invalid path")
    return p


def _overlaps(a: str, b: str) -> bool:
    pa, pb = ("/" if a == "/" else a.rstrip("/") + "/"), ("/" if b == "/" else b.rstrip("/") + "/")
    return a == b or b.startswith(pa) or a.startswith(pb)


def _p95(vals: Sequence[float], k: str) -> float:
    if not vals:
        raise ValueError(f"Missing '{k}'")
    s = sorted(vals)
    r = 0.95 * (len(s) - 1)
    lo, hi = int(math.floor(r)), int(math.ceil(r))
    return round(s[lo] * (1.0 - (r - lo)) + s[hi] * (r - lo), 4)


def _mean(vals: Sequence[float]) -> float:
    return round(sum(vals) / float(len(vals)), 6)


def _hex64(v: Any) -> str:
    s = v.strip().lower() if isinstance(v, str) else ""
    if len(s) != 64 or any(c not in "0123456789abcdef" for c in s):
        raise ValueError("Invalid SHA-256")
    return s


def _no_excl(obj: Mapping[str, Any]) -> None:
    if any(bool(obj.get(k, False)) for k in ("excluded", "excludedFromDenominator", "dropped", "dropSample", "omitted")):
        raise ValueError("Denominator conservation violated")


def _verify_frozen(
    ft_raw: Mapping[str, Any], ft_sha: Optional[str], exp_sha: Optional[str], run_r0s: set[str],
    run_shas: set[str], stat_unit: str, reg_n: int, paired: Mapping[str, Mapping[str, Any]],
    mechs: Mapping[str, float], perf: Mapping[str, float],
) -> Dict[str, Any]:
    ft = _map(ft_raw, "frozen_thresholds")
    r0 = ft.get("r0BudgetAuthId")
    if not isinstance(r0, str) or not r0.strip():
        raise ValueError("Missing r0BudgetAuthId")
    r0 = r0.strip()
    if run_r0s and run_r0s != {r0}:
        raise ValueError("r0BudgetAuthId mismatch")
    sha = _hex64(ft_sha) if ft_sha is not None else None
    if exp_sha is not None and (sha is None or sha != _hex64(exp_sha)):
        raise ValueError("SHA-256 mismatch")
    if run_shas:
        sha = sha or hashlib.sha256(json.dumps(ft, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()
        if run_shas != {sha}:
            raise ValueError("SHA-256 mismatch")
    if ft.get("allowedStatisticalUnits") is not None:
        au = _seq(ft["allowedStatisticalUnits"], "allowedStatisticalUnits", True)
        if any(u not in VALID_UNITS for u in au) or stat_unit not in au:
            raise ValueError("statisticalUnit disallowed")
    min_n = _pos_int(ft.get("minRegisteredN", 1), "minRegisteredN")
    rules = _map(ft.get("thresholds"), "thresholds")
    if not rules or (set(rules) - (set(THRESHOLD_MAP) | {"minContextMechanisms", "maxComponentPerformance"})):
        raise ValueError("Invalid thresholds")
    checks: List[bool] = [reg_n >= min_n]
    for rk, (pk, mk, op) in THRESHOLD_MAP.items():
        if rk in rules:
            if not _num(rules[rk]):
                raise ValueError(f"Bad threshold '{rk}'")
            act, lim = float(paired[pk][mk]), float(rules[rk])
            checks.append(act >= lim - 1e-12 if op == ">=" else act <= lim + 1e-12)
    for k, v in _map(rules.get("minContextMechanisms") or {}, "minContextMechanisms").items():
        if k not in CONTEXT_MECHANISM_KEYS:
            raise ValueError(f"Unknown '{k}'")
        checks.append(mechs[k] >= _rate(v, k) - 1e-12)
    for k, v in _map(rules.get("maxComponentPerformance") or {}, "maxComponentPerformance").items():
        if k not in PERF_KEYS:
            raise ValueError(f"Unknown '{k}'")
        checks.append(perf[k] <= _nonneg(v, k) + 1e-12)
    return {"r0BudgetAuthId": r0, "frozenThresholdsSha256": sha, "minRegisteredN": min_n, "allGatesPassed": all(checks)}


def score_three_arm_runs(
    runs: Sequence[Mapping[str, Any]],
    *,
    tier: str = "dev_task_calibration",
    frozen_thresholds: Optional[Mapping[str, Any]] = None,
    frozen_thresholds_sha256: Optional[str] = None,
    expected_thresholds_sha256: Optional[str] = None,
    claim_improvement: Optional[bool] = None,
) -> Dict[str, Any]:
    if tier not in VALID_TIERS:
        raise ValueError(f"Invalid tier {tier!r}")
    if tier == T_DEV and claim_improvement is True:
        raise ValueError("Cannot claim under dev_task_calibration")
    _seq(runs, "runs", True)
    uids, reg_ns, s_units, r0_ids, shas, units = set(), set(), set(), set(), set(), []
    for i, raw_u in enumerate(runs):
        u = _map(raw_u, f"runs[{i}]")
        _no_excl(u)
        uid, su = u.get("unitId"), u.get("statisticalUnit")
        if not isinstance(uid, str) or not uid.strip() or uid in uids:
            raise ValueError("Invalid/duplicate unitId")
        uids.add(uid)
        if tier == T_DEV and u.get("taskLevelImprovementClaimed") is True:
            raise ValueError("Cannot claim under dev_task_calibration")
        if not isinstance(su, str) or su.strip() in FORBIDDEN_UNITS or su.strip() not in VALID_UNITS:
            raise ValueError(f"Invalid statisticalUnit {su!r}")
        s_units.add(su.strip())
        reg_ns.add(_pos_int(u.get("registeredN"), "registeredN"))
        if u.get("r0BudgetAuthId") is not None:
            r0_ids.add(str(u["r0BudgetAuthId"]).strip())
        if u.get("frozenThresholdsSha256") is not None:
            shas.add(_hex64(u["frozenThresholdsSha256"]))
        units.append(u)
    if len(s_units) != 1 or len(reg_ns) != 1:
        raise ValueError("Inconsistent statisticalUnit or registeredN")
    stat_unit, reg_n = next(iter(s_units)), next(iter(reg_ns))
    if len(units) != reg_n:
        raise ValueError(f"Denominator conservation violated: {len(units)} != {reg_n}")
    wts, roots, mat_ms, sync_ms, u_comp, u_fail = [], [], [], [], 0, 0
    arm_rows: Dict[str, List[Dict[str, Any]]] = {a: [] for a in REQUIRED_ARMS}
    a_comp, a_fail = {a: 0 for a in REQUIRED_ARMS}, {a: 0 for a in REQUIRED_ARMS}
    f_tally: Dict[Tuple[str, str], int] = {}
    m_samps: Dict[str, List[float]] = {k: [] for k in CONTEXT_MECHANISM_KEYS}
    for u in units:
        arms_map = _map(u.get("arms"), "arms")
        if set(arms_map) != set(REQUIRED_ARMS):
            raise ValueError("Must execute exact three arms")
        all_ok = True
        for arm in REQUIRED_ARMS:
            ad = _map(arms_map[arm], arm)
            _no_excl(ad)
            st = ad.get("status")
            if not isinstance(st, str) or st not in VALID_STATUSES:
                raise ValueError(f"Invalid status {st!r}")
            done = st == "completed"
            a_comp[arm] += int(done)
            a_fail[arm] += int(not done)
            all_ok = all_ok and done
            lv, ct = ad.get("levels"), ad.get("contextTools")
            if arm == ARM_A and (ad.get("memexRoot") not in (None, "") or lv not in (None, [], ()) or ct not in (None, False)):
                raise ValueError("Arm A must not mount memexRoot")
            if arm == ARM_B and ((lv is not None and list(lv) != ["l2"]) or ct not in (None, True)):
                raise ValueError("Arm B protocol mismatch")
            if arm == ARM_C and ((lv is not None and list(lv) != ["l2", "l3"]) or ct not in (None, True)):
                raise ValueError("Arm C protocol mismatch")
            wt = _norm_dir(ad.get("worktreePath"), "worktreePath")
            if any(_overlaps(wt, p) for p in wts + roots):
                raise ValueError("worktreePath isolation violated")
            wts.append(wt)
            if arm != ARM_A:
                rt = _norm_dir(ad.get("memexRoot"), "memexRoot")
                if any(_overlaps(rt, p) for p in roots + wts):
                    raise ValueError("memexRoot isolation violated")
                roots.append(rt)
            m = _map(ad.get("metrics"), "metrics")
            rs = m.get(M_SUCC, 0.0 if not done else None)
            succ = (1.0 if rs else 0.0) if isinstance(rs, bool) else _rate(rs, M_SUCC)
            if not done and succ > 0.0:
                raise ValueError("Non-completed sample reported non-zero taskSuccess")
            comp, gnd, col = _rate(m.get(M_COMP), M_COMP), _rate(m.get(M_GND), M_GND), _rate(m.get(M_COL), M_COL)
            metrics = {
                M_SUCC: succ, M_COMP: comp, M_RET: _rate(m.get(M_RET, comp), M_RET),
                M_GND: gnd, M_HAL: _rate(m.get(M_HAL, round(1.0 - gnd, 6)), M_HAL),
                M_COL: col, M_DUP: _rate(m.get(M_DUP, round(1.0 - col, 6)), M_DUP),
            }
            gc = {g: 0 for g in FAILURE_CODE_REGISTRY}
            for item in _seq(ad.get("failures") or [], "failures"):
                im = _map(item, "failure")
                g, c = im.get("goal"), im.get("code")
                if not isinstance(g, str) or g not in FAILURE_CODE_REGISTRY:
                    raise ValueError(f"Unregistered failure goal {g!r}")
                if not isinstance(c, str) or c not in FAILURE_CODE_REGISTRY[g]:
                    raise ValueError(f"Unregistered failure code {c!r}")
                cnt = _pos_int(im.get("count", 1), "count")
                gc[g] += cnt
                f_tally[(g, c)] = f_tally.get((g, c), 0) + cnt
            arm_rows[arm].append({"done": done, "metrics": metrics, "gc": gc})
            if arm != ARM_A:
                rm, rp = _map(ad.get("contextMechanisms"), "mechs"), _map(ad.get("componentPerformance"), "perf")
                for mk in CONTEXT_MECHANISM_KEYS:
                    m_samps[mk].append(_rate(rm.get(mk), mk))
                for lk, sk, dst, req in (("materializeLatenciesMs", PERF_KEYS[0], mat_ms, True), ("syncDeltaLatenciesMs", PERF_KEYS[1], sync_ms, arm == ARM_C)):
                    if req:
                        if rp.get(lk) is not None:
                            dst.extend(_nonneg(x, lk) for x in _seq(rp[lk], lk, True))
                        else:
                            dst.append(_nonneg(rp.get(sk), sk))
        u_comp += int(all_ok)
        u_fail += int(not all_ok)

    def g_sum(rows: List[Dict[str, Any]], gk: str, k1: str, k2: str, rk: str) -> Dict[str, Any]:
        cn = sum(1 for r in rows if r["done"] and r["gc"][gk] == 0)
        return {k1: _mean([r["metrics"][k1] for r in rows]), k2: _mean([r["metrics"][k2] for r in rows]), rk: round(cn / float(reg_n), 6), "failureCount": sum(r["gc"][gk] for r in rows)}

    by_arm = {
        a: {
            "registeredN": reg_n, "completedN": a_comp[a], "failedOrTimedOutN": a_fail[a],
            "completionRate": round(a_comp[a] / float(reg_n), 6),
            "taskSuccessRate": _mean([r["metrics"][M_SUCC] for r in arm_rows[a]]),
            "goal1CompactionContinuity": g_sum(arm_rows[a], G1, M_COMP, M_RET, "amnesiaFreeUnitRate"),
            "goal2BuildGrounding": g_sum(arm_rows[a], G2, M_GND, M_HAL, "hallucinationFreeUnitRate"),
            "goal3ProjectCollaboration": g_sum(arm_rows[a], G3, M_COL, M_DUP, "cleanCollaborationUnitRate"),
        }
        for a in REQUIRED_ARMS
    }

    def pdelta(ta: str, ca: str, goals: Sequence[str]) -> Dict[str, Any]:
        tr, cr, ts, cs = arm_rows[ta], arm_rows[ca], by_arm[ta], by_arm[ca]
        d: Dict[str, Any] = {"treatmentArm": ta, "controlArm": ca, "adjudicatedGoals": list(goals), "pairedN": reg_n}
        for sk, ok in DELTA_SPECS:
            d[ok] = _mean([t["metrics"][sk] - c["metrics"][sk] for t, c in zip(tr, cr)])
        for idx, gk in enumerate(("goal1CompactionContinuity", "goal2BuildGrounding", "goal3ProjectCollaboration"), 1):
            d[f"goal{idx}FailureCountDelta"] = ts[gk]["failureCount"] - cs[gk]["failureCount"]
        return d

    paired = {"B_vs_A": pdelta(ARM_B, ARM_A, (G1, G2)), "C_vs_B": pdelta(ARM_C, ARM_B, (G3,)), "C_vs_A": pdelta(ARM_C, ARM_A, ("overall_end_to_end_gain", G1, G2, G3))}
    mechs = {k: _rate(_mean(m_samps[k]), k) for k in CONTEXT_MECHANISM_KEYS}
    perf = {PERF_KEYS[0]: _p95(mat_ms, PERF_KEYS[0]), PERF_KEYS[1]: _p95(sync_ms, PERF_KEYS[1])}
    observed = [{"goal": g, "code": c, "count": f_tally[(g, c)]} for g, codes in FAILURE_CODE_REGISTRY.items() for c in codes if f_tally.get((g, c), 0) > 0]
    verif: Optional[Dict[str, Any]] = None
    if tier == T_DEV:
        claimed = False
    elif frozen_thresholds is None:
        if claim_improvement is True:
            raise ValueError("Requires --frozen-thresholds")
        claimed = False
    else:
        verif = _verify_frozen(frozen_thresholds, frozen_thresholds_sha256, expected_thresholds_sha256, r0_ids, shas, stat_unit, reg_n, paired, mechs, perf)
        ok = bool(verif["allGatesPassed"])
        if claim_improvement is True and not ok:
            raise ValueError("Frozen gates failed")
        claimed = False if claim_improvement is False else ok
    out: Dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION, "evaluationTier": tier, "taskLevelImprovementClaimed": claimed,
        "taskGoals": {"statisticalUnit": stat_unit, "registeredN": reg_n, "completedN": u_comp, "failedOrTimedOutN": u_fail, "armsExecuted": list(REQUIRED_ARMS), "byArm": by_arm, "pairedComparisons": paired},
        "contextMechanisms": mechs, "componentPerformance": perf, "observedFailures": observed,
    }
    if verif is not None:
        out["acceptanceVerification"] = verif
    return out


def render_markdown_report(s: Mapping[str, Any]) -> str:
    tg, cp = s["taskGoals"], s["componentPerformance"]
    rows = [f"# Memex v0.68 W4-3 Report ({s['evaluationTier']})", f"- Unit: `{tg['statisticalUnit']}` (`N={tg['registeredN']}`, `ok={tg['completedN']}`, `fail={tg['failedOrTimedOutN']}`)"]
    for k, p in tg["pairedComparisons"].items():
        rows.append(f"- `{k}`: succ `{p[D_SUCC]:+.4f}`, G1 `{p[D_COMP]:+.4f}`, G2 `{p[D_GND]:+.4f}`, G3 `{p[D_COL]:+.4f}`")
    if "acceptanceVerification" in s:
        rows.append(f"- R0: `{s['acceptanceVerification']['r0BudgetAuthId']}` | Passed: `{s['acceptanceVerification']['allGatesPassed']}`")
    rows.append(f"- P95(ms): `{cp[PERF_KEYS[0]]:.2f}` / `{cp[PERF_KEYS[1]]:.2f}`")
    return "\n".join(rows) + "\n"


def main(argv: Optional[Sequence[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="Score Memex v0.68 W4-3 three-arm controlled live-host runs.")
    ap.add_argument("--runs-jsonl", required=True)
    ap.add_argument("--tier", required=True, choices=list(VALID_TIERS))
    ap.add_argument("--frozen-thresholds", default=None)
    ap.add_argument("--expected-thresholds-sha256", default=None)
    ap.add_argument("--claim-improvement", action="store_true", default=False)
    ap.add_argument("--out-json", default=None)
    ap.add_argument("--out-md", default=None)
    args = ap.parse_args(argv)
    runs = [json.loads(line) for line in Path(args.runs_jsonl).read_text(encoding="utf-8").splitlines() if line.strip()]
    f_obj, f_sha = None, None
    if args.frozen_thresholds is not None:
        raw_b = Path(args.frozen_thresholds).read_bytes()
        f_sha = hashlib.sha256(raw_b).hexdigest()
        f_obj = json.loads(raw_b.decode("utf-8"))
    res = score_three_arm_runs(
        runs, tier=args.tier, frozen_thresholds=f_obj, frozen_thresholds_sha256=f_sha,
        expected_thresholds_sha256=args.expected_thresholds_sha256,
        claim_improvement=True if args.claim_improvement else None,
    )
    txt = json.dumps(res, indent=2, ensure_ascii=False) + "\n"
    if args.out_json:
        Path(args.out_json).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out_json).write_text(txt, encoding="utf-8")
    else:
        sys.stdout.write(txt)
    if args.out_md:
        Path(args.out_md).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out_md).write_text(render_markdown_report(res), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
