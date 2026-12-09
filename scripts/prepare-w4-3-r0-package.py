#!/usr/bin/env python3
"""Memex v0.68 W4-3 R0 Pre-Registration Freezer, Double-Blind Packager & Unblinder (pure stdlib)."""

from __future__ import annotations

import argparse
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import sys
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

SCORER_PATH = Path(__file__).resolve().parent / "v068-three-arm-scorer.py"
_SPEC = importlib.util.spec_from_file_location("v068_three_arm_scorer_for_r0", SCORER_PATH)
if _SPEC is None or _SPEC.loader is None:
    raise RuntimeError(f"Unable to load scorer module from {SCORER_PATH}")
scorer = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = scorer
_SPEC.loader.exec_module(scorer)

EXPECTED_PROTOCOL_ID = "MEMEX-V068-W4-3-PROTOCOL-v1.0"
SEALED_KEY_SCHEMA = "memex-v0.68-w4-3-sealed-blind-key-v1.0"
PENDING_TOKENS = ("pending", "todo", "tbd", "placeholder", "fill-exact")
HEX_COMMIT_RE = re.compile(r"^[0-9a-f]{7,40}$")
NUMERIC_SCORE_KEYS = (
    scorer.M_SUCC,
    scorer.M_COMP,
    scorer.M_RET,
    scorer.M_GND,
    scorer.M_HAL,
    scorer.M_COL,
    scorer.M_DUP,
)
FORBIDDEN_LEAK_SUBSTRINGS = (
    scorer.ARM_A,
    scorer.ARM_B,
    scorer.ARM_C,
    '"arm"',
    '"memexRoot"',
    '"levels"',
    '"contextTools"',
    '"worktreePath"',
    '"contextMechanisms"',
    '"componentPerformance"',
)


def _canonical_json_bytes(obj: Any) -> bytes:
    return (json.dumps(obj, sort_keys=True, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def _compact_canonical_sha256(obj: Any) -> str:
    payload = json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _load_json(path: Path) -> Dict[str, Any]:
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{path}: expected JSON object")
    return data


def _load_jsonl(path: Path) -> List[Dict[str, Any]]:
    rows: List[Dict[str, Any]] = []
    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        line = raw.strip()
        if not line:
            continue
        obj = json.loads(line)
        if not isinstance(obj, dict):
            raise ValueError(f"{path}:{lineno}: expected JSON object")
        rows.append(obj)
    if not rows:
        raise ValueError(f"{path}: JSONL file must not be empty")
    return rows


def validate_preregistration_dict(raw: Mapping[str, Any]) -> Dict[str, Any]:
    doc = dict(scorer._map(raw, "preregistration"))
    if doc.get("protocolId") != EXPECTED_PROTOCOL_ID:
        raise ValueError(f"protocolId must be {EXPECTED_PROTOCOL_ID!r}, got {doc.get('protocolId')!r}")
    if doc.get("schemaVersion") != scorer.SCHEMA_VERSION:
        raise ValueError(f"schemaVersion must be {scorer.SCHEMA_VERSION!r}, got {doc.get('schemaVersion')!r}")

    r0 = doc.get("r0BudgetAuthId")
    if not isinstance(r0, str) or not r0.strip():
        raise ValueError("r0BudgetAuthId must be a non-empty string")
    r0_clean = r0.strip()
    r0_lower = r0_clean.lower()
    if any(tok in r0_lower for tok in PENDING_TOKENS):
        raise ValueError(f"r0BudgetAuthId still contains unfrozen placeholder: {r0_clean!r}")
    if not r0_clean.startswith("R0-"):
        raise ValueError(f"r0BudgetAuthId must start with 'R0-', got {r0_clean!r}")
    doc["r0BudgetAuthId"] = r0_clean

    commit_raw = doc.get("candidateGitCommit")
    if not isinstance(commit_raw, str) or not commit_raw.strip():
        raise ValueError("candidateGitCommit must not be empty")
    commit_clean = commit_raw.strip().lower()
    if any(tok in commit_clean for tok in PENDING_TOKENS) or not HEX_COMMIT_RE.match(commit_clean):
        raise ValueError(f"candidateGitCommit must be a 7-40 char hex Git SHA, got {commit_raw!r}")
    doc["candidateGitCommit"] = commit_clean

    host = dict(scorer._map(doc.get("hostEnvironment"), "hostEnvironment"))
    for hk in ("hostName", "hostVersion", "modelId"):
        hv = host.get(hk)
        if not isinstance(hv, str) or not hv.strip():
            raise ValueError(f"hostEnvironment.{hk} must be non-empty string")
        if any(tok in hv.strip().lower() for tok in PENDING_TOKENS):
            raise ValueError(f"hostEnvironment.{hk} still contains placeholder {hv!r}")
    doc["hostEnvironment"] = host

    eval_goals = list(scorer._parse_evaluated_goals(doc.get("evaluatedGoals")))
    doc["evaluatedGoals"] = eval_goals

    allowed_units = [str(u).strip() for u in scorer._seq(doc.get("allowedStatisticalUnits"), "allowedStatisticalUnits", True)]
    if any(u not in scorer.VALID_UNITS for u in allowed_units):
        raise ValueError(f"Invalid allowedStatisticalUnits: {allowed_units!r}")
    if scorer.G3 in eval_goals and any(u not in scorer.PROJECT_LEVEL_UNITS for u in allowed_units):
        raise ValueError(
            f"Goal 3 ({scorer.G3}) requires allowedStatisticalUnits to be project-level "
            f"{scorer.PROJECT_LEVEL_UNITS!r}, got {allowed_units!r}"
        )
    doc["allowedStatisticalUnits"] = allowed_units

    min_n = scorer._pos_int(doc.get("minRegisteredN"), "minRegisteredN")
    reg_units_raw = scorer._seq(doc.get("registeredUnits"), "registeredUnits", True)
    if len(reg_units_raw) < min_n:
        raise ValueError(f"registeredUnits count ({len(reg_units_raw)}) < minRegisteredN ({min_n})")

    seen_uids: set[str] = set()
    norm_reg_units: List[Dict[str, Any]] = []
    for idx, ru_raw in enumerate(reg_units_raw):
        ru = dict(scorer._map(ru_raw, f"registeredUnits[{idx}]"))
        uid = ru.get("unitId")
        if not isinstance(uid, str) or not uid.strip() or uid.strip() in seen_uids:
            raise ValueError(f"registeredUnits[{idx}].unitId invalid or duplicate: {uid!r}")
        uid_clean = uid.strip()
        seen_uids.add(uid_clean)
        su = ru.get("statisticalUnit", allowed_units[0])
        if not isinstance(su, str) or su.strip() not in allowed_units:
            raise ValueError(f"registeredUnits[{idx}].statisticalUnit {su!r} not in {allowed_units!r}")
        cmd = ru.get("unifiedQualityGateCommand")
        if not isinstance(cmd, str) or not cmd.strip():
            raise ValueError(f"registeredUnits[{idx}].unifiedQualityGateCommand must be non-empty")
        cap = dict(scorer._map(ru.get("projectBudgetCap"), f"registeredUnits[{idx}].projectBudgetCap"))
        scorer._check_mr08_cost_and_quality_guards(cap, f"registeredUnits[{idx}].projectBudgetCap")
        scorer._nonneg(cap.get("maxTotalTokens"), f"registeredUnits[{idx}].projectBudgetCap.maxTotalTokens")
        scorer._nonneg(cap.get("maxWallClockSec"), f"registeredUnits[{idx}].projectBudgetCap.maxWallClockSec")
        ru["unitId"] = uid_clean
        ru["statisticalUnit"] = su.strip()
        ru["unifiedQualityGateCommand"] = cmd.strip()
        cap["costScope"] = scorer.ALLOWED_COST_SCOPE
        ru["projectBudgetCap"] = cap
        norm_reg_units.append(ru)
    doc["registeredUnits"] = norm_reg_units

    rules = dict(scorer._map(doc.get("thresholds"), "thresholds"))
    extra_rule_keys = set(rules) - (set(scorer.THRESHOLD_MAP) | {"minContextMechanisms", "maxComponentPerformance"})
    if not rules or extra_rule_keys:
        raise ValueError(f"Invalid threshold keys: {sorted(extra_rule_keys)!r}")
    if set(eval_goals) == set(scorer.ALL_GOALS):
        missing_t = [k for k in scorer.THRESHOLD_MAP if k not in rules]
        if missing_t:
            raise ValueError(f"Full 3-goal preregistration missing thresholds: {missing_t!r}")
    for tk in scorer.THRESHOLD_MAP:
        if tk in rules and not scorer._num(rules[tk]):
            raise ValueError(f"thresholds.{tk} must be a finite number")
    min_mechs = dict(scorer._map(rules.get("minContextMechanisms"), "thresholds.minContextMechanisms"))
    if set(min_mechs) != set(scorer.CONTEXT_MECHANISM_KEYS):
        raise ValueError(f"minContextMechanisms must specify all {list(scorer.CONTEXT_MECHANISM_KEYS)!r}")
    for mk, mv in min_mechs.items():
        scorer._rate(mv, f"thresholds.minContextMechanisms.{mk}")
    max_perf = dict(scorer._map(rules.get("maxComponentPerformance"), "thresholds.maxComponentPerformance"))
    if set(max_perf) != set(scorer.PERF_KEYS):
        raise ValueError(f"maxComponentPerformance must specify all {list(scorer.PERF_KEYS)!r}")
    for pk, pv in max_perf.items():
        scorer._nonneg(pv, f"thresholds.maxComponentPerformance.{pk}")
    doc["thresholds"] = rules

    bp = dict(scorer._map(doc.get("blindingPlan"), "blindingPlan"))
    min_rev = scorer._pos_int(bp.get("minIndependentReviewers", 2), "blindingPlan.minIndependentReviewers")
    if min_rev < 2:
        raise ValueError("blindingPlan.minIndependentReviewers must be >= 2")
    spread = scorer._rate(bp.get("maxScoreSpreadBeforeAdjudication", 0.20), "blindingPlan.maxScoreSpreadBeforeAdjudication")
    if spread <= 0.0:
        raise ValueError("blindingPlan.maxScoreSpreadBeforeAdjudication must be > 0")
    prefix = str(bp.get("packetIdPrefix") or "BLIND_PACKET_").strip()
    if not prefix:
        raise ValueError("blindingPlan.packetIdPrefix must be non-empty")
    bp["minIndependentReviewers"] = min_rev
    bp["maxScoreSpreadBeforeAdjudication"] = spread
    bp["packetIdPrefix"] = prefix
    doc["blindingPlan"] = bp

    # Strip template-only instructional notes upon freeze normalization
    doc.pop("r0BudgetAuthNote", None)
    doc.pop("candidateGitCommitNote", None)
    return doc


def freeze_preregistration(
    prereg_path: Path,
    out_frozen_path: Path,
    *,
    out_sha256_path: Optional[Path] = None,
) -> Dict[str, Any]:
    validated = validate_preregistration_dict(_load_json(prereg_path))
    canonical_bytes = _canonical_json_bytes(validated)
    sha256_hex = hashlib.sha256(canonical_bytes).hexdigest()
    out_frozen_path.parent.mkdir(parents=True, exist_ok=True)
    out_frozen_path.write_bytes(canonical_bytes)
    if out_sha256_path is not None:
        out_sha256_path.parent.mkdir(parents=True, exist_ok=True)
        out_sha256_path.write_text(f"{sha256_hex}  {out_frozen_path.name}\n", encoding="utf-8")
    return {
        "status": "FROZEN",
        "protocolId": validated["protocolId"],
        "r0BudgetAuthId": validated["r0BudgetAuthId"],
        "candidateGitCommit": validated["candidateGitCommit"],
        "registeredUnitsN": len(validated["registeredUnits"]),
        "minRegisteredN": validated["minRegisteredN"],
        "frozenThresholdsPath": str(out_frozen_path),
        "frozenThresholdsSha256": sha256_hex,
    }


def _normalize_raw_host_runs(
    raw_rows: Sequence[Mapping[str, Any]],
    frozen_doc: Mapping[str, Any],
) -> List[Dict[str, Any]]:
    reg_by_id = {u["unitId"]: u for u in frozen_doc["registeredUnits"]}
    expected_uids = list(reg_by_id)
    grouped: Dict[str, Dict[str, Dict[str, Any]]] = {}
    unit_stat: Dict[str, str] = {}

    for idx, row in enumerate(raw_rows):
        scorer._no_excl(row)
        scorer._check_mr08_cost_and_quality_guards(row, f"rawRuns[{idx}]")
        uid_raw = row.get("unitId")
        if not isinstance(uid_raw, str) or not uid_raw.strip():
            raise ValueError(f"rawRuns[{idx}]: missing unitId")
        uid = uid_raw.strip()
        if uid not in reg_by_id:
            raise ValueError(f"rawRuns[{idx}]: unitId {uid!r} is not in frozen registeredUnits")
        su = str(row.get("statisticalUnit") or reg_by_id[uid]["statisticalUnit"]).strip()
        if su != reg_by_id[uid]["statisticalUnit"]:
            raise ValueError(f"rawRuns[{idx}]: statisticalUnit mismatch on {uid!r}")
        unit_stat[uid] = su

        if "arms" in row and row["arms"] is not None:
            if uid in grouped:
                raise ValueError(f"Duplicate unit row for {uid!r}")
            arms_obj = scorer._map(row["arms"], f"rawRuns[{idx}].arms")
            grouped[uid] = {k: dict(scorer._map(v, f"{uid}.{k}")) for k, v in arms_obj.items()}
        else:
            arm_name = row.get("arm")
            if not isinstance(arm_name, str) or arm_name not in scorer.REQUIRED_ARMS:
                raise ValueError(f"rawRuns[{idx}]: expected 'arms' map or valid 'arm' in {scorer.REQUIRED_ARMS!r}")
            grouped.setdefault(uid, {})
            if arm_name in grouped[uid]:
                raise ValueError(f"Duplicate (unitId={uid!r}, arm={arm_name!r}) in raw runs")
            arm_entry = {k: v for k, v in row.items() if k not in ("unitId", "statisticalUnit", "arm", "registeredN", "r0BudgetAuthId", "frozenThresholdsSha256")}
            grouped[uid][arm_name] = arm_entry

    if set(grouped) != set(expected_uids):
        missing = sorted(set(expected_uids) - set(grouped))
        raise ValueError(f"Denominator conservation violated: missing registered units {missing!r}")

    wts: List[str] = []
    roots: List[str] = []
    normalized_units: List[Dict[str, Any]] = []
    cost_flags: List[bool] = []

    for uid in expected_uids:
        arms_map = grouped[uid]
        if set(arms_map) != set(scorer.REQUIRED_ARMS):
            raise ValueError(f"Unit {uid!r} must include exact three arms {list(scorer.REQUIRED_ARMS)!r}")
        clean_arms: Dict[str, Dict[str, Any]] = {}
        for arm in scorer.REQUIRED_ARMS:
            ad = arms_map[arm]
            scorer._no_excl(ad)
            scorer._check_mr08_cost_and_quality_guards(ad, f"unit[{uid}].{arm}")
            st = ad.get("status", "completed")
            if not isinstance(st, str) or st not in scorer.VALID_STATUSES:
                raise ValueError(f"unit[{uid}].{arm}: invalid status {st!r}")
            wt = scorer._norm_dir(ad.get("worktreePath"), f"unit[{uid}].{arm}.worktreePath")
            if any(scorer._overlaps(wt, p) for p in wts + roots):
                raise ValueError(f"unit[{uid}].{arm}: worktreePath isolation violated ({wt})")
            wts.append(wt)

            lv = ad.get("levels")
            ct = ad.get("contextTools")
            if arm == scorer.ARM_A:
                if ad.get("memexRoot") not in (None, "") or lv not in (None, [], ()) or ct not in (None, False):
                    raise ValueError(f"unit[{uid}].{arm}: Arm A must not mount memexRoot or enable contextTools")
                rt = None
                norm_lv: List[str] = []
                norm_ct = False
                mechs = None
                perf = None
            else:
                rt = scorer._norm_dir(ad.get("memexRoot"), f"unit[{uid}].{arm}.memexRoot")
                if any(scorer._overlaps(rt, p) for p in roots + wts):
                    raise ValueError(f"unit[{uid}].{arm}: memexRoot isolation violated ({rt})")
                roots.append(rt)
                expected_lv = ["l2"] if arm == scorer.ARM_B else ["l2", "l3"]
                if lv is not None and list(lv) != expected_lv:
                    raise ValueError(f"unit[{uid}].{arm}: levels mismatch, expected {expected_lv!r}")
                if ct not in (None, True):
                    raise ValueError(f"unit[{uid}].{arm}: contextTools must be True")
                norm_lv = expected_lv
                norm_ct = True
                rm = scorer._map(ad.get("contextMechanisms"), f"unit[{uid}].{arm}.contextMechanisms")
                mechs = {mk: scorer._rate(rm.get(mk), f"unit[{uid}].{arm}.{mk}") for mk in scorer.CONTEXT_MECHANISM_KEYS}
                rp = dict(scorer._map(ad.get("componentPerformance"), f"unit[{uid}].{arm}.componentPerformance"))
                if rp.get("materializeLatenciesMs") is None and rp.get(scorer.PERF_KEYS[0]) is None:
                    raise ValueError(f"unit[{uid}].{arm}: missing materialize latency in componentPerformance")
                if arm == scorer.ARM_C and rp.get("syncDeltaLatenciesMs") is None and rp.get(scorer.PERF_KEYS[1]) is None:
                    raise ValueError(f"unit[{uid}].{arm}: missing syncDelta latency in componentPerformance")
                perf = rp

            raw_cost = ad.get("aggregateProjectCost") if ad.get("aggregateProjectCost") is not None else ad.get("aggregateCost")
            parsed_cost: Optional[Dict[str, Any]] = None
            if raw_cost is not None:
                parsed_cost = dict(scorer._parse_aggregate_cost(raw_cost, f"unit[{uid}].{arm}"))
                parsed_cost["costScope"] = scorer.ALLOWED_COST_SCOPE
                cost_flags.append(True)
            else:
                cost_flags.append(False)

            clean_arms[arm] = {
                "status": st,
                "worktreePath": wt,
                "memexRoot": rt,
                "levels": norm_lv,
                "contextTools": norm_ct,
                "contextMechanisms": mechs,
                "componentPerformance": perf,
                "aggregateCost": parsed_cost,
            }
        normalized_units.append({
            "unitId": uid,
            "statisticalUnit": unit_stat[uid],
            "unifiedQualityGateCommand": reg_by_id[uid]["unifiedQualityGateCommand"],
            "arms": clean_arms,
        })

    if any(cost_flags) and not all(cost_flags):
        raise ValueError("Inconsistent aggregateProjectCost/aggregateCost: must be present on all (unitId, arm) entries when used")
    return normalized_units


def _compute_mapping_commitment(salt: str, frozen_sha256: str, packets: Sequence[Mapping[str, Any]]) -> str:
    core = [
        {
            "blindPacketId": p["blindPacketId"],
            "unitId": p["unitId"],
            "arm": p["arm"],
            "status": p["machineMetadata"]["status"],
            "worktreePath": p["machineMetadata"]["worktreePath"],
            "memexRoot": p["machineMetadata"]["memexRoot"],
        }
        for p in sorted(packets, key=lambda x: str(x["blindPacketId"]))
    ]
    return _compact_canonical_sha256({
        "salt": salt,
        "frozenThresholdsSha256": frozen_sha256,
        "packets": core,
    })


def _assert_zero_blinding_leak(worksheet_text: str) -> None:
    for forbidden in FORBIDDEN_LEAK_SUBSTRINGS:
        if forbidden in worksheet_text:
            raise AssertionError(f"CRITICAL BLINDING LEAK DETECTED in worksheet: {forbidden!r}")


def create_blind_package(
    frozen_thresholds_path: Path,
    raw_runs_jsonl_path: Path,
    out_sealed_key_path: Path,
    out_worksheet_path: Path,
    *,
    expected_thresholds_sha256: Optional[str] = None,
    reviewers: Optional[Sequence[str]] = None,
) -> Dict[str, Any]:
    frozen_bytes = frozen_thresholds_path.read_bytes()
    frozen_sha256 = hashlib.sha256(frozen_bytes).hexdigest()
    if expected_thresholds_sha256 is not None and frozen_sha256 != scorer._hex64(expected_thresholds_sha256):
        raise ValueError(f"Frozen thresholds SHA-256 mismatch: {frozen_sha256} != {expected_thresholds_sha256}")
    frozen_doc = validate_preregistration_dict(json.loads(frozen_bytes.decode("utf-8")))

    min_rev = int(frozen_doc["blindingPlan"]["minIndependentReviewers"])
    if reviewers is None:
        rev_list = [f"reviewer_{i:02d}" for i in range(1, min_rev + 1)]
    else:
        rev_list = [r.strip() for r in reviewers if isinstance(r, str) and r.strip()]
    if len(set(rev_list)) != len(rev_list) or len(rev_list) < min_rev:
        raise ValueError(f"Require at least {min_rev} distinct reviewer IDs, got {rev_list!r}")

    units = _normalize_raw_host_runs(_load_jsonl(raw_runs_jsonl_path), frozen_doc)
    prefix = str(frozen_doc["blindingPlan"]["packetIdPrefix"])
    rng = secrets.SystemRandom()

    used_packet_ids: set[str] = set()
    sealed_packets: List[Dict[str, Any]] = []
    for u in units:
        arms_shuffled = list(scorer.REQUIRED_ARMS)
        rng.shuffle(arms_shuffled)
        for arm in arms_shuffled:
            while True:
                pid = f"{prefix}{secrets.token_hex(4).upper()}"
                if pid not in used_packet_ids:
                    used_packet_ids.add(pid)
                    break
            sealed_packets.append({
                "blindPacketId": pid,
                "unitId": u["unitId"],
                "statisticalUnit": u["statisticalUnit"],
                "unifiedQualityGateCommand": u["unifiedQualityGateCommand"],
                "arm": arm,
                "machineMetadata": u["arms"][arm],
            })
    rng.shuffle(sealed_packets)

    salt = secrets.token_hex(16)
    commitment_sha = _compute_mapping_commitment(salt, frozen_sha256, sealed_packets)

    sealed_payload = {
        "schemaVersion": SEALED_KEY_SCHEMA,
        "protocolId": frozen_doc["protocolId"],
        "goalSchemaVersion": scorer.SCHEMA_VERSION,
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "r0BudgetAuthId": frozen_doc["r0BudgetAuthId"],
        "candidateGitCommit": frozen_doc["candidateGitCommit"],
        "frozenThresholdsSha256": frozen_sha256,
        "registeredN": len(units),
        "totalBlindPackets": len(sealed_packets),
        "assignedReviewers": rev_list,
        "blindingPlan": frozen_doc["blindingPlan"],
        "commitmentSalt": salt,
        "mappingCommitmentSha256": commitment_sha,
        "packets": sealed_packets,
    }

    worksheet_lines: List[str] = []
    for pkt in sealed_packets:
        for rev_id in rev_list:
            blank_row = {
                "blindPacketId": pkt["blindPacketId"],
                "unitId": pkt["unitId"],
                "reviewerId": rev_id,
                "unifiedQualityGateCommand": pkt["unifiedQualityGateCommand"],
                "unifiedQualityGatePassed": None,
                "taskSuccess": None,
                "compactionContinuityScore": None,
                "activeConstraintRetentionRate": None,
                "buildGroundingScore": None,
                "hallucinationRate": None,
                "projectCollaborationEfficiencyScore": None,
                "duplicateWorkRate": None,
                "failures": [],
                "evidenceNotes": "",
            }
            worksheet_lines.append(json.dumps(blank_row, ensure_ascii=False))

    worksheet_text = "\n".join(worksheet_lines) + "\n"
    _assert_zero_blinding_leak(worksheet_text)

    out_sealed_key_path.parent.mkdir(parents=True, exist_ok=True)
    out_sealed_key_path.write_bytes(_canonical_json_bytes(sealed_payload))
    try:
        os.chmod(out_sealed_key_path, 0o600)
    except OSError:
        pass

    out_worksheet_path.parent.mkdir(parents=True, exist_ok=True)
    out_worksheet_path.write_text(worksheet_text, encoding="utf-8")

    return {
        "status": "BLIND_PACKAGE_CREATED",
        "r0BudgetAuthId": frozen_doc["r0BudgetAuthId"],
        "frozenThresholdsSha256": frozen_sha256,
        "mappingCommitmentSha256": commitment_sha,
        "registeredUnitsN": len(units),
        "blindPacketsN": len(sealed_packets),
        "worksheetRowsN": len(worksheet_lines),
        "reviewers": rev_list,
        "sealedKeyPath": str(out_sealed_key_path),
        "worksheetPath": str(out_worksheet_path),
    }


def _validate_single_review_row(row: Mapping[str, Any], ctx: str) -> Dict[str, Any]:
    scorer._no_excl(row)
    pid = row.get("blindPacketId")
    uid = row.get("unitId")
    rid = row.get("reviewerId")
    if not isinstance(pid, str) or not pid.strip():
        raise ValueError(f"{ctx}: missing blindPacketId")
    if not isinstance(uid, str) or not uid.strip():
        raise ValueError(f"{ctx}: missing unitId")
    if not isinstance(rid, str) or not rid.strip():
        raise ValueError(f"{ctx}: missing reviewerId")

    uqg = row.get("unifiedQualityGatePassed")
    if not isinstance(uqg, bool):
        raise ValueError(f"{ctx}({pid},{rid}): unifiedQualityGatePassed must be filled boolean, got {uqg!r}")

    raw_succ = row.get(scorer.M_SUCC)
    if raw_succ is None:
        raise ValueError(f"{ctx}({pid},{rid}): taskSuccess must be filled")
    succ = (1.0 if raw_succ else 0.0) if isinstance(raw_succ, bool) else scorer._rate(raw_succ, f"{ctx}.taskSuccess")
    if not uqg and succ > 0.0:
        raise ValueError(f"{ctx}({pid},{rid}): unifiedQualityGatePassed is False but taskSuccess={succ} > 0")

    scores: Dict[str, float] = {scorer.M_SUCC: succ}
    for mk in NUMERIC_SCORE_KEYS[1:]:
        val = row.get(mk)
        if val is None:
            raise ValueError(f"{ctx}({pid},{rid}): score field '{mk}' is unfilled (null)")
        scores[mk] = scorer._rate(val, f"{ctx}.{mk}")

    failures_norm: Dict[Tuple[str, str], int] = {}
    for item in scorer._seq(row.get("failures") or [], f"{ctx}.failures"):
        im = scorer._map(item, f"{ctx}.failure")
        g, c = im.get("goal"), im.get("code")
        if not isinstance(g, str) or g not in scorer.FAILURE_CODE_REGISTRY:
            raise ValueError(f"{ctx}({pid},{rid}): unregistered failure goal {g!r}")
        if not isinstance(c, str) or c not in scorer.FAILURE_CODE_REGISTRY[g]:
            raise ValueError(f"{ctx}({pid},{rid}): unregistered failure code {c!r}")
        cnt = scorer._pos_int(im.get("count", 1), f"{ctx}.failure.count")
        failures_norm[(g, c)] = failures_norm.get((g, c), 0) + cnt

    notes = row.get("evidenceNotes", "")
    if not isinstance(notes, str) or not notes.strip():
        raise ValueError(f"{ctx}({pid},{rid}): evidenceNotes must be non-empty")

    is_adj = row.get("isAdjudication", False)
    if not isinstance(is_adj, bool):
        raise ValueError(f"{ctx}({pid},{rid}): isAdjudication must be boolean")

    return {
        "blindPacketId": pid.strip(),
        "unitId": uid.strip(),
        "reviewerId": rid.strip(),
        "isAdjudication": is_adj,
        "unifiedQualityGatePassed": uqg,
        "metrics": scores,
        "failuresMap": failures_norm,
        "evidenceNotes": notes.strip(),
    }


def unblind_and_merge_scores(
    sealed_key_path: Path,
    scored_worksheet_path: Path,
    out_runs_jsonl_path: Path,
    *,
    frozen_thresholds_path: Optional[Path] = None,
    out_audit_json_path: Optional[Path] = None,
) -> Dict[str, Any]:
    sealed = _load_json(sealed_key_path)
    if sealed.get("schemaVersion") != SEALED_KEY_SCHEMA:
        raise ValueError(f"Unsupported sealed key schemaVersion: {sealed.get('schemaVersion')!r}")

    salt = str(sealed.get("commitmentSalt") or "")
    ft_sha = scorer._hex64(sealed.get("frozenThresholdsSha256"))
    if frozen_thresholds_path is not None:
        actual_ft_sha = hashlib.sha256(frozen_thresholds_path.read_bytes()).hexdigest()
        if actual_ft_sha != ft_sha:
            raise ValueError(f"Frozen thresholds SHA-256 mismatch against sealed key: {actual_ft_sha} != {ft_sha}")

    packets = list(scorer._seq(sealed.get("packets"), "sealed.packets", True))
    expected_commit = scorer._hex64(sealed.get("mappingCommitmentSha256"))
    recomputed_commit = _compute_mapping_commitment(salt, ft_sha, packets)
    if recomputed_commit != expected_commit:
        raise ValueError("SEALED KEY INTEGRITY VIOLATION: mappingCommitmentSha256 mismatch (tampered mapping)")

    reg_n = scorer._pos_int(sealed.get("registeredN"), "sealed.registeredN")
    if len(packets) != 3 * reg_n:
        raise ValueError(f"Denominator conservation violated in sealed key: {len(packets)} != 3 * {reg_n}")

    bp = scorer._map(sealed.get("blindingPlan") or {}, "sealed.blindingPlan")
    min_rev = scorer._pos_int(bp.get("minIndependentReviewers", 2), "minIndependentReviewers")
    max_spread = scorer._rate(bp.get("maxScoreSpreadBeforeAdjudication", 0.20), "maxScoreSpreadBeforeAdjudication")

    packet_by_id: Dict[str, Dict[str, Any]] = {}
    for p in packets:
        pm = dict(scorer._map(p, "packet"))
        packet_by_id[str(pm["blindPacketId"])] = pm

    raw_ws_rows = _load_jsonl(scored_worksheet_path)
    primary_by_pkt: Dict[str, List[Dict[str, Any]]] = {pid: [] for pid in packet_by_id}
    arbiter_by_pkt: Dict[str, List[Dict[str, Any]]] = {pid: [] for pid in packet_by_id}

    for idx, raw_row in enumerate(raw_ws_rows, start=1):
        v = _validate_single_review_row(raw_row, f"worksheet[{idx}]")
        pid = v["blindPacketId"]
        if pid not in packet_by_id:
            raise ValueError(f"worksheet[{idx}]: unknown blindPacketId {pid!r} not in sealed key")
        if v["unitId"] != packet_by_id[pid]["unitId"]:
            raise ValueError(f"worksheet[{idx}]: unitId mismatch for {pid!r}")
        target_bucket = arbiter_by_pkt[pid] if v["isAdjudication"] else primary_by_pkt[pid]
        if any(existing["reviewerId"] == v["reviewerId"] for existing in target_bucket):
            raise ValueError(f"worksheet[{idx}]: duplicate reviewerId {v['reviewerId']!r} on packet {pid!r}")
        target_bucket.append(v)

    missing_packets = [pid for pid, revs in primary_by_pkt.items() if len(revs) < min_rev]
    if missing_packets:
        raise ValueError(
            f"Denominator conservation / double-blind review incomplete: {len(missing_packets)} packet(s) "
            f"have fewer than {min_rev} independent reviews: {missing_packets[:5]!r}"
        )

    unit_order: List[str] = []
    unit_meta: Dict[str, Tuple[str, str]] = {}
    reconstructed_arms: Dict[str, Dict[str, Dict[str, Any]]] = {}
    adjudicated_packets: List[str] = []

    for pid, pkt in packet_by_id.items():
        uid = str(pkt["unitId"])
        arm = str(pkt["arm"])
        if uid not in unit_meta:
            unit_order.append(uid)
            unit_meta[uid] = (str(pkt["statisticalUnit"]), str(pkt.get("unifiedQualityGateCommand", "")))
        prim = primary_by_pkt[pid]
        arbs = arbiter_by_pkt[pid]
        prim_rids = {r["reviewerId"] for r in prim}

        uqg_vals = {r["unifiedQualityGatePassed"] for r in prim}
        spreads = {
            mk: round(max(r["metrics"][mk] for r in prim) - min(r["metrics"][mk] for r in prim), 6)
            for mk in NUMERIC_SCORE_KEYS
        }
        needs_arb = (len(uqg_vals) > 1) or any(sp > max_spread + 1e-12 for sp in spreads.values())

        if needs_arb:
            if len(arbs) != 1:
                raise ValueError(
                    f"Packet {pid!r} has reviewer disagreement (gate={sorted(uqg_vals)}, maxSpread={max(spreads.values()):.4f} "
                    f"> {max_spread:.4f}) and requires exactly 1 adjudication row (isAdjudication=true), found {len(arbs)}"
                )
            arb = arbs[0]
            if arb["reviewerId"] in prim_rids:
                raise ValueError(f"Packet {pid!r}: arbiter {arb['reviewerId']!r} must be independent of primary reviewers")
            merged_uqg = arb["unifiedQualityGatePassed"]
            merged_metrics = dict(arb["metrics"])
            merged_fmap = dict(arb["failuresMap"])
            adjudicated_packets.append(pid)
        else:
            if arbs:
                arb = arbs[0]
                if arb["reviewerId"] in prim_rids:
                    raise ValueError(f"Packet {pid!r}: arbiter {arb['reviewerId']!r} overlaps primary reviewers")
                merged_uqg = arb["unifiedQualityGatePassed"]
                merged_metrics = dict(arb["metrics"])
                merged_fmap = dict(arb["failuresMap"])
                adjudicated_packets.append(pid)
            else:
                merged_uqg = next(iter(uqg_vals))
                merged_metrics = {
                    mk: scorer._mean([r["metrics"][mk] for r in prim])
                    for mk in NUMERIC_SCORE_KEYS
                }
                all_fcodes = {fc for r in prim for fc in r["failuresMap"]}
                merged_fmap = {
                    fc: max(r["failuresMap"].get(fc, 0) for r in prim)
                    for fc in all_fcodes
                }

        mach = dict(scorer._map(pkt["machineMetadata"], f"{pid}.machineMetadata"))
        st = str(mach["status"])
        if st != "completed" and merged_metrics[scorer.M_SUCC] > 0.0:
            raise ValueError(
                f"Packet {pid!r} ({uid}, {arm}) has execution status={st!r} != 'completed' "
                f"but reviewers assigned non-zero taskSuccess={merged_metrics[scorer.M_SUCC]}"
            )
        if not merged_uqg and merged_metrics[scorer.M_SUCC] > 0.0:
            raise ValueError(f"Packet {pid!r}: merged unifiedQualityGatePassed is False with taskSuccess > 0")

        failures_list = [
            {"goal": g, "code": c, "count": merged_fmap[(g, c)]}
            for g, codes in scorer.FAILURE_CODE_REGISTRY.items()
            for c in codes
            if merged_fmap.get((g, c), 0) > 0
        ]

        arm_record: Dict[str, Any] = {
            "status": st,
            "worktreePath": mach["worktreePath"],
            "memexRoot": mach["memexRoot"],
            "levels": mach["levels"],
            "contextTools": mach["contextTools"],
            "unifiedQualityGatePassed": merged_uqg,
            "qualityFloorVerified": True,
            "metrics": merged_metrics,
            "failures": failures_list,
        }
        if mach.get("contextMechanisms") is not None:
            arm_record["contextMechanisms"] = mach["contextMechanisms"]
        if mach.get("componentPerformance") is not None:
            arm_record["componentPerformance"] = mach["componentPerformance"]
        if mach.get("aggregateCost") is not None:
            cost_copy = dict(mach["aggregateCost"])
            cost_copy["costScope"] = scorer.ALLOWED_COST_SCOPE
            cost_copy["qualityFloorVerified"] = True
            arm_record["aggregateCost"] = cost_copy

        reconstructed_arms.setdefault(uid, {})[arm] = arm_record

    if len(unit_order) != reg_n:
        raise ValueError(f"Reconstructed unit count {len(unit_order)} != registeredN {reg_n}")

    out_lines: List[str] = []
    for uid in sorted(unit_order):
        arms_for_u = reconstructed_arms[uid]
        if set(arms_for_u) != set(scorer.REQUIRED_ARMS):
            raise ValueError(f"Reconstructed unit {uid!r} missing required arms")
        unit_obj = {
            "unitId": uid,
            "statisticalUnit": unit_meta[uid][0],
            "registeredN": reg_n,
            "r0BudgetAuthId": sealed["r0BudgetAuthId"],
            "frozenThresholdsSha256": ft_sha,
            "qualityFloorVerified": True,
            "costScope": scorer.ALLOWED_COST_SCOPE,
            "arms": {arm: arms_for_u[arm] for arm in scorer.REQUIRED_ARMS},
        }
        out_lines.append(json.dumps(unit_obj, ensure_ascii=False))

    out_runs_jsonl_path.parent.mkdir(parents=True, exist_ok=True)
    out_runs_jsonl_path.write_text("\n".join(out_lines) + "\n", encoding="utf-8")
    out_runs_sha = hashlib.sha256(out_runs_jsonl_path.read_bytes()).hexdigest()

    audit_summary = {
        "status": "UNBLINDED_AND_MERGED",
        "protocolId": sealed.get("protocolId"),
        "r0BudgetAuthId": sealed["r0BudgetAuthId"],
        "candidateGitCommit": sealed["candidateGitCommit"],
        "frozenThresholdsSha256": ft_sha,
        "mappingCommitmentSha256": expected_commit,
        "registeredUnitsN": reg_n,
        "totalPacketsUnblinded": len(packets),
        "adjudicatedPacketsCount": len(adjudicated_packets),
        "adjudicatedPacketIds": sorted(adjudicated_packets),
        "outRunsJsonlPath": str(out_runs_jsonl_path),
        "outRunsJsonlSha256": out_runs_sha,
    }
    if out_audit_json_path is not None:
        out_audit_json_path.parent.mkdir(parents=True, exist_ok=True)
        out_audit_json_path.write_bytes(_canonical_json_bytes(audit_summary))
    return audit_summary


def build_arg_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        description="Memex v0.68 W4-3 R0 pre-registration freezer, double-blind worksheet generator, and unblinder."
    )
    sub = ap.add_subparsers(dest="subcommand", required=True)

    p_freeze = sub.add_parser("freeze", help="Validate filled R0 pre-registration JSON and lock frozen-thresholds.json SHA-256.")
    p_freeze.add_argument("--input", "--prereg-json", dest="input_path", required=True, help="Filled R0 pre-registration JSON path.")
    p_freeze.add_argument("--out", "--out-frozen-json", dest="out_path", required=True, help="Output frozen-thresholds.json path.")
    p_freeze.add_argument("--out-sha256", dest="out_sha256", default=None, help="Optional output .sha256 checksum file path.")

    p_blind = sub.add_parser("blind", help="Generate sealed blind key and arm-stripped reviewer worksheet JSONL.")
    p_blind.add_argument("--frozen-thresholds", required=True, help="Frozen thresholds JSON path produced by 'freeze'.")
    p_blind.add_argument("--expected-thresholds-sha256", default=None, help="Optional expected 64-hex SHA-256 of frozen thresholds.")
    p_blind.add_argument("--raw-runs-jsonl", required=True, help="Host execution metadata JSONL path.")
    p_blind.add_argument("--reviewers", default=None, help="Comma-separated reviewer IDs (default: reviewer_01,reviewer_02).")
    p_blind.add_argument("--out-sealed-key", required=True, help="Output path for blind-key-SEALED.json.")
    p_blind.add_argument("--out-worksheet", required=True, help="Output path for blank blind-worksheet.jsonl.")

    p_unblind = sub.add_parser("unblind", help="Verify sealed key & 100% sample conservation, merge blind reviews, and restore 3-arm JSONL.")
    p_unblind.add_argument("--sealed-key", required=True, help="Path to blind-key-SEALED.json.")
    p_unblind.add_argument("--scored-worksheet", required=True, help="Completed blind-worksheet.jsonl from all reviewers.")
    p_unblind.add_argument("--frozen-thresholds", default=None, help="Optional frozen-thresholds.json path for cross-verification.")
    p_unblind.add_argument("--out-runs-jsonl", required=True, help="Output three-arm runs JSONL for v068-three-arm-scorer.py.")
    p_unblind.add_argument("--out-audit-json", default=None, help="Optional unblinding audit summary JSON output path.")

    return ap


def main(argv: Optional[Sequence[str]] = None) -> int:
    args = build_arg_parser().parse_args(argv)
    try:
        if args.subcommand == "freeze":
            res = freeze_preregistration(
                Path(args.input_path),
                Path(args.out_path),
                out_sha256_path=Path(args.out_sha256) if args.out_sha256 else None,
            )
        elif args.subcommand == "blind":
            revs = [x.strip() for x in args.reviewers.split(",") if x.strip()] if args.reviewers else None
            res = create_blind_package(
                Path(args.frozen_thresholds),
                Path(args.raw_runs_jsonl),
                Path(args.out_sealed_key),
                Path(args.out_worksheet),
                expected_thresholds_sha256=args.expected_thresholds_sha256,
                reviewers=revs,
            )
        elif args.subcommand == "unblind":
            res = unblind_and_merge_scores(
                Path(args.sealed_key),
                Path(args.scored_worksheet),
                Path(args.out_runs_jsonl),
                frozen_thresholds_path=Path(args.frozen_thresholds) if args.frozen_thresholds else None,
                out_audit_json_path=Path(args.out_audit_json) if args.out_audit_json else None,
            )
        else:
            raise ValueError(f"Unknown subcommand: {args.subcommand!r}")
    except (OSError, ValueError, TypeError, AssertionError, json.JSONDecodeError) as exc:
        sys.stderr.write(f"[prepare-w4-3-r0-package:{args.subcommand}] ERROR: {exc}\n")
        return 2

    sys.stdout.write(json.dumps(res, indent=2, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
