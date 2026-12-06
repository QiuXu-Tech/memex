"""Pure strict scoring, cross-round quantile aggregation, and statistical bounds for Memex v0.67."""
from __future__ import annotations

import math
import random
import statistics
from collections import Counter, defaultdict
from typing import Any


def percentile_nearest_rank(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = max(0, min(len(ordered) - 1, math.ceil(len(ordered) * p) - 1))
    return ordered[idx]


def cluster_bootstrap_ci(
    items_by_family: dict[str, list[float]],
    n_boot: int = 5000,
    seed: int = 20261206,
) -> dict[str, Any]:
    rng = random.Random(seed)
    families = sorted(items_by_family.keys())
    k = len(families)
    if k == 0:
        return {"ci": [0.0, 0.0], "degenerate": True, "error_families_count": 0, "families_n": 0}

    error_families = sum(1 for fid in families if any(v > 0 for v in items_by_family[fid]))
    total_errors = sum(sum(vals) for vals in items_by_family.values())
    if total_errors == 0:
        return {
            "ci": [0.0, 0.0],
            "degenerate": True,
            "error_families_count": 0,
            "families_n": k,
        }

    estimates: list[float] = []
    for _ in range(n_boot):
        sampled = [families[rng.randrange(k)] for _ in range(k)]
        num = 0.0
        den = 0
        for fid in sampled:
            vals = items_by_family[fid]
            num += sum(vals)
            den += len(vals)
        estimates.append(num / den if den else 0.0)
    estimates.sort()
    lo = estimates[int(0.025 * n_boot)]
    hi = estimates[min(n_boot - 1, int(0.975 * n_boot))]
    return {
        "ci": [round(lo, 4), round(hi, 4)],
        "degenerate": lo == hi,
        "error_families_count": error_families,
        "families_n": k,
    }


def clopper_pearson_upper_95(k_errors: int, n_total: int) -> float:
    if n_total <= 0 or k_errors >= n_total:
        return 1.0
    if k_errors == 0:
        return 1.0 - (0.05 ** (1.0 / n_total))
    lo, hi = 0.0, 1.0
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        tail = sum(math.comb(n_total, i) * (mid ** i) * ((1.0 - mid) ** (n_total - i)) for i in range(k_errors + 1))
        if tail > 0.05:
            lo = mid
        else:
            hi = mid
    return hi


def score_acceptance(
    accepted_ids: list[str] | None,
    allowed_ids: list[str],
    required_groups: list[list[str]] | None = None,
) -> dict[str, Any]:
    """Strictly evaluate accepted IDs against query-specific allowed set and required evidence groups."""
    acc = [str(x) for x in (accepted_ids or []) if x]
    if not acc:
        return {
            "at_least_one_correct": False,
            "all_accepted_valid": False,
            "groups_satisfied": False,
            "exact_support": False,
            "matched_allowed_ids": [],
            "extra_wrong_ids": [],
            "extra_wrong_count": 0,
        }
    allowed_set = set(str(x) for x in allowed_ids)
    matched = [x for x in acc if x in allowed_set]
    extra_wrong = [x for x in acc if x not in allowed_set]
    at_least_one = len(matched) > 0
    all_valid = at_least_one and len(extra_wrong) == 0

    groups = required_groups if required_groups is not None else ([list(allowed_set)] if allowed_set else [])
    acc_set = set(acc)
    groups_ok = all(bool(acc_set & set(group)) for group in groups) if groups else at_least_one

    return {
        "at_least_one_correct": at_least_one,
        "all_accepted_valid": all_valid,
        "groups_satisfied": groups_ok,
        "exact_support": bool(all_valid and groups_ok),
        "matched_allowed_ids": matched,
        "extra_wrong_ids": extra_wrong,
        "extra_wrong_count": len(extra_wrong),
    }


def summarize_rounds(samples: list[dict[str, Any]], split: str, arm: str) -> dict[str, Any]:
    filtered = [s for s in samples if s.get("split") == split and s.get("arm") == arm]
    by_round: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for s in filtered:
        by_round[int(s.get("round", 0))].append(s)

    per_round: list[dict[str, Any]] = []
    error_count = 0
    timeout_count = 0
    families = {str(s["family_id"]) for s in filtered if s.get("family_id")}

    for r_idx in sorted(by_round.keys()):
        r_samples = by_round[r_idx]
        lats = [float(s["elapsed_ms"]) for s in r_samples if s.get("error") is None and s.get("elapsed_ms") is not None]
        r_errs = sum(1 for s in r_samples if s.get("error") is not None)
        r_tos = sum(1 for s in r_samples if str(s.get("error") or "").endswith("timeout"))
        error_count += r_errs
        timeout_count += r_tos
        per_round.append({
            "round": r_idx,
            "n_total": len(r_samples),
            "n_ok": len(lats),
            "error_count": r_errs,
            "timeout_count": r_tos,
            "p50": round(percentile_nearest_rank(lats, 0.50), 3) if lats else None,
            "p95": round(percentile_nearest_rank(lats, 0.95), 3) if lats else None,
            "p99": round(percentile_nearest_rank(lats, 0.99), 3) if lats else None,
            "mean": round(sum(lats) / len(lats), 3) if lats else None,
        })

    def _med(key: str) -> float | None:
        vals = [float(r[key]) for r in per_round if r[key] is not None]
        return round(float(statistics.median(vals)), 3) if vals else None

    return {
        "split": split,
        "arm": arm,
        "rounds_n": len(per_round),
        "samples_total": len(filtered),
        "error_count": error_count,
        "timeout_count": timeout_count,
        "families_n": len(families),
        "latency_ms": {
            "p50": _med("p50"),
            "p95": _med("p95"),
            "p99": _med("p99"),
            "mean": _med("mean"),
        },
        "per_round": per_round,
    }


def score_split_strict(
    arm_samples: list[dict[str, Any]],
    baseline_samples: list[dict[str, Any]],
    eval_items: list[dict[str, Any]],
    *,
    has_acceptance_layer: bool,
    verification_level: str | None = None,
) -> dict[str, Any]:
    """Score one split across rounds; quality uses round 0 while accounting all errors across all rounds."""
    if not eval_items:
        raise ValueError("eval_items must not be empty")
    split = eval_items[0]["split"]
    arm_name = arm_samples[0]["arm"] if arm_samples else "unknown"
    round_summary = summarize_rounds(arm_samples, split, arm_name)

    arm_r0 = {s["query_id"]: s for s in arm_samples if s.get("split") == split and int(s.get("round", 0)) == 0}
    base_r0 = {s["query_id"]: s for s in baseline_samples if s.get("split") == split and int(s.get("round", 0)) == 0}

    ans_items = [e for e in eval_items if e["answerable"]]
    unans_items = [e for e in eval_items if not e["answerable"]]

    ans_hit_count = 0
    paired_diffs: list[int] = []
    at_least_one_correct_count = 0
    exact_support_count = 0
    extra_wrong_acceptance_count = 0
    mismatched_support_ids: list[str] = []
    false_reject_ids: list[str] = []
    status_counts_ans: Counter[str] = Counter()
    observed_n = 0

    for item in ans_items:
        qid = item["id"]
        out = arm_r0.get(qid)
        base_out = base_r0.get(qid)
        if out is not None and out.get("error") is None:
            observed_n += 1
        hit_ids = (out or {}).get("hit_ids") or []
        base_hits = (base_out or {}).get("hit_ids") or []
        allowed = item.get("allowed_support_ids") or item.get("relevant_ids") or []
        req_groups = item.get("required_groups")

        hit_ok = bool(set(hit_ids[:5]) & set(allowed)) and (out is not None and out.get("error") is None)
        base_ok = bool(set(base_hits[:5]) & set(allowed)) and (base_out is not None and base_out.get("error") is None)
        ans_hit_count += int(hit_ok)
        paired_diffs.append(int(hit_ok) - int(base_ok))

        if has_acceptance_layer:
            if out is None or out.get("error") is not None:
                false_reject_ids.append(qid)
                status_counts_ans["error"] += 1
                continue
            accepted_ids = out.get("accepted_ids") or []
            st = out.get("status") or ("supported" if accepted_ids else "insufficient")
            status_counts_ans[str(st)] += 1
            if accepted_ids:
                acc_score = score_acceptance(accepted_ids, allowed, req_groups)
                if acc_score["at_least_one_correct"]:
                    at_least_one_correct_count += 1
                if acc_score["extra_wrong_count"] > 0:
                    extra_wrong_acceptance_count += 1
                if acc_score["exact_support"]:
                    exact_support_count += 1
                else:
                    mismatched_support_ids.append(qid)
            else:
                false_reject_ids.append(qid)

    false_accept_ids: list[str] = []
    correct_abstain_count = 0
    unans_with_candidates = 0
    per_cat: dict[str, dict[str, Any]] = defaultdict(lambda: {"n": 0, "false_accept": 0, "correct_abstain": 0, "status_counts": Counter()})
    fam_false_accept: dict[str, list[float]] = defaultdict(list)
    status_counts_unans: Counter[str] = Counter()

    for item in unans_items:
        qid = item["id"]
        cat = item["category"]
        out = arm_r0.get(qid)
        if out is not None and out.get("error") is None:
            observed_n += 1
        hit_ids = (out or {}).get("hit_ids") or []
        if hit_ids:
            unans_with_candidates += 1
        per_cat[cat]["n"] += 1

        if not has_acceptance_layer:
            st = "candidate_returned" if hit_ids else "empty"
            status_counts_unans[st] += 1
            per_cat[cat]["status_counts"][st] += 1
            continue

        if out is None or out.get("error") is not None:
            status_counts_unans["error"] += 1
            per_cat[cat]["status_counts"]["error"] += 1
            # Do not count a runtime error as a clean abstention; error_count fails G0/G2
            fam_false_accept[item["family_id"]].append(0.0)
            continue

        accepted_ids = out.get("accepted_ids") or []
        accepted = len(accepted_ids) > 0 or out.get("status") == "supported"
        st = str(out.get("status") or ("supported" if accepted else "insufficient"))
        status_counts_unans[st] += 1
        per_cat[cat]["status_counts"][st] += 1
        fam_false_accept[item["family_id"]].append(1.0 if accepted else 0.0)
        if accepted:
            false_accept_ids.append(qid)
            per_cat[cat]["false_accept"] += 1
        else:
            correct_abstain_count += 1
            per_cat[cat]["correct_abstain"] += 1

    n_ans = len(ans_items)
    n_unans = len(unans_items)
    expected_n = n_ans + n_unans

    r0_bytes = sum(int((arm_r0.get(e["id"]) or {}).get("bytes_read") or 0) for e in eval_items)
    r0_tokens = sum(int((arm_r0.get(e["id"]) or {}).get("evidence_tokens") or 0) for e in eval_items)

    boot = cluster_bootstrap_ci(fam_false_accept) if has_acceptance_layer else None
    cp_upper = clopper_pearson_upper_95(len(false_accept_ids), n_unans) if has_acceptance_layer else None

    return {
        "has_acceptance_layer": has_acceptance_layer,
        "verification_level": verification_level,
        "expected_n": expected_n,
        "observed_n": observed_n,
        "error_count": round_summary["error_count"],
        "timeout_count": round_summary["timeout_count"],
        "answerable_n": n_ans,
        "unanswerable_n": n_unans,
        "families_n": len({e["family_id"] for e in eval_items}),
        "answerable_top5_hits": ans_hit_count,
        "answerable_top5_recall": round(ans_hit_count / max(1, n_ans), 4),
        "recall_delta_vs_baseline": round(sum(paired_diffs) / max(1, n_ans), 4),
        "at_least_one_correct_count": at_least_one_correct_count if has_acceptance_layer else None,
        "exact_support_count": exact_support_count if has_acceptance_layer else None,
        "exact_support_rate": round(exact_support_count / max(1, n_ans), 4) if has_acceptance_layer else None,
        "extra_wrong_acceptance_count": extra_wrong_acceptance_count if has_acceptance_layer else None,
        "mismatched_support_count": len(mismatched_support_ids) if has_acceptance_layer else None,
        "mismatched_support_rate": round(len(mismatched_support_ids) / max(1, n_ans), 4) if has_acceptance_layer else None,
        "mismatched_support_ids": mismatched_support_ids if has_acceptance_layer else None,
        "false_rejection_count": len(false_reject_ids) if has_acceptance_layer else None,
        "false_rejection_rate": round(len(false_reject_ids) / max(1, n_ans), 4) if has_acceptance_layer else None,
        "false_rejection_ids": false_reject_ids if has_acceptance_layer else None,
        "unanswerable_with_lexical_candidates": unans_with_candidates,
        "false_acceptance_count": len(false_accept_ids) if has_acceptance_layer else None,
        "false_acceptance_rate": round(len(false_accept_ids) / max(1, n_unans), 4) if has_acceptance_layer else None,
        "false_acceptance_ids": false_accept_ids if has_acceptance_layer else None,
        "cluster_bootstrap_95_ci": boot["ci"] if boot else None,
        "cluster_bootstrap_degenerate": boot["degenerate"] if boot else None,
        "error_families_count": boot["error_families_count"] if boot else None,
        "exact_binomial_95_upper_bound": round(cp_upper, 4) if cp_upper is not None else None,
        "iid_binomial_95_upper_assumption": "iid_reference_only_ignores_family_clustering" if has_acceptance_layer else None,
        "correct_abstention_count": correct_abstain_count if has_acceptance_layer else None,
        "correct_abstention_rate": round(correct_abstain_count / max(1, n_unans), 4) if has_acceptance_layer else None,
        "status_distribution_answerable": dict(status_counts_ans) if has_acceptance_layer else None,
        "status_distribution_unanswerable": dict(status_counts_unans),
        "per_unanswerable_category": {
            k: {
                "n": v["n"],
                "false_accept": v["false_accept"] if has_acceptance_layer else None,
                "false_accept_rate": round(v["false_accept"] / max(1, v["n"]), 4) if has_acceptance_layer else None,
                "correct_abstain": v["correct_abstain"] if has_acceptance_layer else None,
                "status_counts": dict(v["status_counts"]),
            }
            for k, v in sorted(per_cat.items())
        },
        "performance": {
            **round_summary["latency_ms"],
            "per_round": round_summary["per_round"],
            "bytes_read_round0": r0_bytes,
            "evidence_tokens_round0": r0_tokens,
        },
    }
