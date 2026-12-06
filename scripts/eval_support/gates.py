"""Machine-readable release gate checker for Memex v0.67 evidence and overhead checks."""
from __future__ import annotations

from typing import Any


DEFAULT_GATE_THRESHOLDS: dict[str, Any] = {
    "max_false_acceptance_rate": 0.01,
    "min_exact_support_rate": 0.98,
    "min_recall_delta_vs_baseline": -0.01,
    "max_verify_p95_overhead_ratio": 0.20,
    "target_split": "holdout",
    "baseline_arm": "B66",
    "candidate_off_arm": "C67_off",
    "candidate_on_arm": "C67_on",
}


def evaluate_release_gates(report: dict[str, Any], thresholds: dict[str, Any] | None = None) -> dict[str, Any]:
    cfg = {**DEFAULT_GATE_THRESHOLDS, **(thresholds or {})}
    failures: list[str] = []

    proto_sha = report.get("protocol_sha256")
    exp_proto_sha = report.get("expected_protocol_sha256")
    if not proto_sha or (exp_proto_sha and proto_sha != exp_proto_sha):
        failures.append(f"protocol_hash_mismatch: got {proto_sha}, expected {exp_proto_sha}")

    target_split = cfg["target_split"]
    split_data = (report.get("splits") or {}).get(target_split)
    if not isinstance(split_data, dict):
        failures.append(f"missing_split:{target_split}")
        return {"passed": False, "failures": failures, "thresholds": cfg}

    required_arms = report.get("required_arms") or [
        cfg["baseline_arm"],
        cfg["candidate_off_arm"],
        cfg["candidate_on_arm"],
    ]
    for arm in required_arms:
        if arm not in split_data:
            failures.append(f"missing_arm:{arm}")
            continue
        arm_d = split_data[arm]
        if int(arm_d.get("error_count", 0)) > 0:
            failures.append(f"arm_errors:{arm}:{arm_d.get('error_count')}")
        if int(arm_d.get("observed_n", 0)) != int(arm_d.get("expected_n", -1)):
            failures.append(f"incomplete_samples:{arm}:{arm_d.get('observed_n')}/{arm_d.get('expected_n')}")

    if failures:
        return {"passed": False, "failures": failures, "thresholds": cfg}

    cand_on = split_data.get(cfg["candidate_on_arm"])
    cand_off = split_data.get(cfg["candidate_off_arm"])
    if cand_on:
        if cand_on.get("verification_level") != "production":
            failures.append(f"non_production_verification_level:{cand_on.get('verification_level')}")
        fa_rate = cand_on.get("false_acceptance_rate")
        if fa_rate is None or float(fa_rate) > float(cfg["max_false_acceptance_rate"]):
            failures.append(f"false_acceptance_rate_exceeded:{fa_rate}>{cfg['max_false_acceptance_rate']}")
        ex_rate = cand_on.get("exact_support_rate")
        if ex_rate is None or float(ex_rate) < float(cfg["min_exact_support_rate"]):
            failures.append(f"exact_support_rate_below_gate:{ex_rate}<{cfg['min_exact_support_rate']}")
        rec_delta = cand_on.get("recall_delta_vs_baseline")
        if rec_delta is None or float(rec_delta) < float(cfg["min_recall_delta_vs_baseline"]):
            failures.append(f"recall_drop_exceeded:{rec_delta}<{cfg['min_recall_delta_vs_baseline']}")

    if cand_on and cand_off:
        p95_on = (cand_on.get("performance") or {}).get("p95")
        p95_off = (cand_off.get("performance") or {}).get("p95")
        if p95_on is None or p95_off is None or float(p95_off) <= 0:
            failures.append(f"invalid_p95_for_overhead:{p95_on}/{p95_off}")
        else:
            overhead = (float(p95_on) / float(p95_off)) - 1.0
            if overhead > float(cfg["max_verify_p95_overhead_ratio"]):
                failures.append(f"verify_p95_overhead_exceeded:{overhead:.4f}>{cfg['max_verify_p95_overhead_ratio']}")

    scoped = report.get("scoped_contract")
    if not isinstance(scoped, dict):
        failures.append("missing_scoped_contract")
    else:
        if int(scoped.get("false_acceptances", 1)) != 0:
            failures.append(f"scoped_contract_false_acceptances:{scoped.get('false_acceptances')}")
        if int(scoped.get("positive_supported", -1)) != int(scoped.get("positive_checks", 0)):
            failures.append(f"scoped_contract_positive_miss:{scoped.get('positive_supported')}/{scoped.get('positive_checks')}")

    return {"passed": len(failures) == 0, "failures": failures, "thresholds": cfg}
