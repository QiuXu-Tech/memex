#!/usr/bin/env python3
"""Evaluate unscoped evidence recall, strict acceptance, abstention, and MCP latency (R1 / v0.67)."""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any

SCRIPTS_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPTS_DIR.parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

from eval_support.gates import evaluate_release_gates  # noqa: E402
from eval_support.metrics import score_split_strict  # noqa: E402
from eval_support.runtime import (  # noqa: E402
    RuntimeIdentityError,
    RuntimeSpec,
    compute_runtime_sha256,
    load_runtime_manifest,
    materialize_store_for_runtime,
    run_mcp,
    verify_runtime,
)

PUBLIC_DIR = REPO_ROOT / "docs/research/unscoped-evidence-v1"
ISOLATED_DIR = REPO_ROOT / "evaluation/isolated-unscoped-v1"
R0_EXP_PATH = REPO_ROOT / "docs/research/2026-12-03/exposure-register.json"


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def audit_isolation_and_leakage(manifest: dict, public_queries: list[dict], eval_items: list[dict], archive_spec: dict) -> dict:
    assert sha256_file(PUBLIC_DIR / "queries.jsonl") == manifest["sha256"]["queries_jsonl"], "queries.jsonl hash mismatch"
    assert sha256_file(ISOLATED_DIR / "evaluator-key.jsonl") == manifest["sha256"]["isolated_evaluator_key_jsonl"], "evaluator-key.jsonl hash mismatch"
    assert sha256_file(ISOLATED_DIR / "archive-spec.json") == manifest["sha256"]["isolated_archive_spec_json"], "archive-spec.json hash mismatch"

    allowed_public_keys = {"id", "split", "language", "query"}
    for q in public_queries:
        if set(q.keys()) != allowed_public_keys:
            raise ValueError(f"Leakage in public query {q.get('id')}: unexpected keys {set(q.keys()) - allowed_public_keys}")

    dev_fams = {e["family_id"] for e in eval_items if e["split"] == "dev"}
    hold_fams = {e["family_id"] for e in eval_items if e["split"] == "holdout"}
    if dev_fams & hold_fams:
        raise ValueError(f"Family overlap between dev and holdout: {dev_fams & hold_fams}")

    if R0_EXP_PATH.is_file():
        r0_exp = json.loads(R0_EXP_PATH.read_text(encoding="utf-8"))
        r0_fams = {f["family_id"] for f in r0_exp["families"]}
        if (dev_fams | hold_fams) & r0_fams:
            raise ValueError("Family overlap with R0 historical/exposed register")

    rec_ids = {r["id"] for r in archive_spec["records"]}
    for q in public_queries:
        qtext = q["query"]
        if "TOK-" in qtext or "synthetic://" in qtext:
            raise ValueError(f"Gold value or source URI leaked into query {q['id']}: {qtext}")
        for rid in rec_ids:
            if rid in qtext:
                raise ValueError(f"Record ID {rid} leaked into query {q['id']}")

    return {
        "dev_families": len(dev_fams),
        "holdout_families": len(hold_fams),
        "public_queries_checked": len(public_queries),
        "leakage_detected": False,
    }


def render_v067_regression_md(report: dict[str, Any]) -> str:
    target_split = "holdout" if "holdout" in report["splits"] else "dev"
    sp = report["splits"][target_split]
    rows = []
    for arm_name, data in sp.items():
        perf = data["performance"]
        if not data["has_acceptance_layer"]:
            rows.append(
                f"| `{arm_name}` | {data['answerable_top5_hits']}/{data['answerable_n']} ({data['answerable_top5_recall']*100:.2f}%) | "
                f"—（无接受层） | —（{data['unanswerable_with_lexical_candidates']}/{data['unanswerable_n']} 返回候选） | "
                f"{perf['p50']:.2f} / {perf['p95']:.2f} / {perf['p99']:.2f} |"
            )
        else:
            ci = data["cluster_bootstrap_95_ci"]
            deg = " (退化)" if data.get("cluster_bootstrap_degenerate") else ""
            rows.append(
                f"| `{arm_name}` (`{data.get('verification_level')}`) | {data['answerable_top5_hits']}/{data['answerable_n']} ({data['answerable_top5_recall']*100:.2f}%) | "
                f"{data['exact_support_count']} / {data['mismatched_support_count']} / {data['false_rejection_count']} (extra_wrong={data['extra_wrong_acceptance_count']}) | "
                f"{data['false_acceptance_count']}/{data['unanswerable_n']} ({data['false_acceptance_rate']*100:.2f}%, CI [{ci[0]*100:.2f}%, {ci[1]*100:.2f}%]{deg}) | "
                f"{perf['p50']:.2f} / {perf['p95']:.2f} / {perf['p99']:.2f} |"
            )
    table = "\n".join(rows)
    gate_str = "PASS" if report["gate_evaluation"]["passed"] else f"FAIL ({report['gate_evaluation']['failures']})"
    return f"""# Memex v0.67 严格评分复算与已曝光回归报告

协议哈希：`{report["protocol_sha256"]}` · 数据状态：**`{report["dataset_exposure_status"]}`**（旧公开 R1 语料，仅作回归验证，不充当新独立留出）
门禁结论：**{gate_str}**

## Split `{target_split}` 汇总（逐轮分位数跨轮中位数）

| 对照臂 | 可答 Top-5 候选召回 | 精确支持 / 错配 / 误拒答 | 不可答错误接受率与聚类区间 | MCP `p50 / p95 / p99` (ms) |
| --- | ---: | ---: | ---: | ---: |
{table}
"""


def _default_current_manifest() -> tuple[dict[str, Any], dict[str, RuntimeSpec]]:
    import subprocess
    proto_path = REPO_ROOT / "docs/research/v0.67/protocol.md"
    proto_sha = sha256_file(proto_path)
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=REPO_ROOT, text=True).strip()
    tree = subprocess.check_output(["git", "rev-parse", "HEAD^{tree}"], cwd=REPO_ROOT, text=True).strip()
    rt_sha = compute_runtime_sha256(REPO_ROOT)
    spec = RuntimeSpec(
        name="C67",
        root=str(REPO_ROOT),
        commit=commit,
        tree=tree,
        runtime_sha256=rt_sha,
        capabilities={"evidence_search": True, "verify_evidence": True, "eval_modes": True},
        allow_dirty=True,
    )
    raw = {
        "protocol_path": str(proto_path),
        "protocol_sha256": proto_sha,
        "request_timeout_s": 30.0,
        "run_timeout_s": 300.0,
    }
    return raw, {"B66": spec, "C67": spec}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--split", choices=("dev", "all"), default="dev")
    parser.add_argument("--rounds", type=int, default=3)
    parser.add_argument("--runtime-manifest", type=Path, default=None, help="Explicit runtime manifest JSON defining B66/M66/C67")
    parser.add_argument("--out-dir", type=Path, default=None, help="Directory to write raw-samples.jsonl, summary.json, and results.md")
    parser.add_argument("--include-ablations", action="store_true", help="Also run C0/C1 ablation modes under explicit eval flag")
    parser.add_argument("--no-gate-exit", action="store_true", help="Diagnostic mode only: do not fail exit code on quality gate failure (protocol/runtime errors still fail)")
    args = parser.parse_args(argv)

    node_bin = shutil.which("node")
    if not node_bin:
        print("ERROR: node executable not found in PATH", file=sys.stderr)
        return 2

    try:
        if args.runtime_manifest is not None:
            manifest_cfg, runtimes = load_runtime_manifest(args.runtime_manifest)
        else:
            manifest_cfg, runtimes = _default_current_manifest()

        proto_path = Path(manifest_cfg["protocol_path"])
        if not proto_path.is_absolute():
            proto_path = (REPO_ROOT / proto_path).resolve()
        if not proto_path.is_file():
            print(f"ERROR: protocol file missing: {proto_path}", file=sys.stderr)
            return 2
        actual_proto_sha = sha256_file(proto_path)
        expected_proto_sha = manifest_cfg.get("protocol_sha256")
        if not expected_proto_sha or actual_proto_sha != expected_proto_sha:
            print(f"ERROR: protocol_sha256 mismatch: expected {expected_proto_sha}, got {actual_proto_sha}", file=sys.stderr)
            return 2

        if "B66" not in runtimes:
            print("ERROR: runtime manifest missing required baseline 'B66'", file=sys.stderr)
            return 2
        cand_rt_name = "C67" if "C67" in runtimes else ("M66" if "M66" in runtimes else None)
        if cand_rt_name is None:
            print("ERROR: runtime manifest missing candidate runtime ('C67' or 'M66')", file=sys.stderr)
            return 2

        runtime_receipts = {name: verify_runtime(spec) for name, spec in runtimes.items()}
    except (RuntimeIdentityError, KeyError, ValueError, OSError) as exc:
        print(f"ERROR: runtime/manifest verification failed: {exc}", file=sys.stderr)
        return 2

    ds_manifest = json.loads((PUBLIC_DIR / "manifest.json").read_text(encoding="utf-8"))
    public_queries = [json.loads(line) for line in (PUBLIC_DIR / "queries.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    eval_items = [json.loads(line) for line in (ISOLATED_DIR / "evaluator-key.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    archive_spec = json.loads((ISOLATED_DIR / "archive-spec.json").read_text(encoding="utf-8"))
    eval_by_id = {e["id"]: e for e in eval_items}

    leakage_audit = audit_isolation_and_leakage(ds_manifest, public_queries, eval_items, archive_spec)

    selected_splits = {"dev"} if args.split == "dev" else {"dev", "holdout"}
    active_queries = [q for q in public_queries if q["split"] in selected_splits]

    def _to_rpc_requests(q_list: list[dict[str, Any]]) -> list[dict[str, Any]]:
        reqs = []
        for q in q_list:
            meta = eval_by_id.get(q["id"], {})
            q_args: dict[str, Any] = {"query": q["query"], "limit": 5}
            if "source" in q:
                q_args["source"] = q["source"]
            if "version" in q:
                q_args["version"] = q["version"]
            reqs.append({
                "query_id": q["id"],
                "split": q.get("split", "regression"),
                "family_id": meta.get("family_id"),
                "method": "tools/call",
                "params": {"name": "memory_search", "arguments": q_args},
            })
        return reqs

    rpc_requests = _to_rpc_requests(active_queries)
    warmup_reqs = rpc_requests[:5]

    cand_rt = runtimes[cand_rt_name]
    cand_caps = cand_rt.capabilities
    eval_flag = [] if cand_caps.get("legacy_unflagged_eval_modes") else ["--allow-eval-modes"]

    arm_defs: list[tuple[str, RuntimeSpec, list[str], bool, str | None]] = [
        ("B66", runtimes["B66"], [], False, None),
        (f"{cand_rt_name}_off", cand_rt, [], False, None),
        (f"{cand_rt_name}_on", cand_rt, ["--evidence-verify"], True, "production"),
    ]
    if "M66" in runtimes and cand_rt_name != "M66":
        arm_defs.insert(1, ("M66_on", runtimes["M66"], ["--evidence-verify"], True, "production"))
    if args.include_ablations:
        arm_defs.extend([
            (f"{cand_rt_name}_c0_ablation", cand_rt, ["--evidence-verify", "--verify-mode", "c0_retrieval_only", *eval_flag], True, "ablation"),
            (f"{cand_rt_name}_c1_ablation", cand_rt, ["--evidence-verify", "--verify-mode", "c1_entity_scope", *eval_flag], True, "ablation"),
        ])

    req_timeout = float(manifest_cfg.get("request_timeout_s", 30.0))
    run_timeout = float(manifest_cfg.get("run_timeout_s", 300.0))

    all_raw_samples: list[dict[str, Any]] = []
    stage_resources: list[dict[str, Any]] = []

    with tempfile.TemporaryDirectory(prefix="memex-v067-eval-") as tmp:
        tmp_path = Path(tmp)
        ws_dir = tmp_path / "ws-main"
        other_ws_dir = tmp_path / "ws-foreign"
        ws_dir.mkdir(parents=True)
        other_ws_dir.mkdir(parents=True)

        # Build strictly isolated store per distinct runtime!
        stores_by_rt: dict[str, Path] = {}
        store_receipts: dict[str, Any] = {}
        for rt_name, rt_spec in runtimes.items():
            st_dir = tmp_path / f"store-{rt_name}"
            store_receipts[rt_name] = materialize_store_for_runtime(
                node_bin, rt_spec, ISOLATED_DIR / "archive-spec.json", st_dir, ws_dir, other_ws_dir
            )
            stores_by_rt[rt_name] = st_dir

        for r_idx in range(args.rounds):
            order = arm_defs if r_idx % 2 == 0 else list(reversed(arm_defs))
            for arm_name, rt_spec, cli_flags, has_acc, ver_lvl in order:
                res = run_mcp(
                    node_bin,
                    rt_spec,
                    stores_by_rt[rt_spec.name],
                    rpc_requests,
                    cwd=ws_dir,
                    extra_args=cli_flags,
                    warmup_requests=warmup_reqs,
                    request_timeout_s=req_timeout,
                    run_timeout_s=run_timeout,
                )
                stage_resources.append({
                    "arm": arm_name,
                    "round": r_idx,
                    "runtime": rt_spec.name,
                    "cpu_ms": res["cpu_ms"],
                    "os_peak_rss_mib": res["peak_rss_mib"],
                    "exit_code": res["exit_code"],
                    "fatal_abort_error": res["fatal_abort_error"],
                })
                for idx_s, s in enumerate(res["samples"]):
                    ver = s.get("verification") or {}
                    acc_ids = ver.get("acceptedIds") or []
                    actual_lvl = ver.get("verificationLevel") or ver_lvl
                    all_raw_samples.append({
                        "run_id": f"{arm_name}-r{r_idx}-{idx_s}",
                        "arm": arm_name,
                        "round": r_idx,
                        "query_id": s["query_id"],
                        "split": s["split"],
                        "family_id": s["family_id"],
                        "hit_ids": s["hit_ids"],
                        "accepted_ids": acc_ids if has_acc else [],
                        "returned_accepted_ids": ver.get("returnedAcceptedIds") if has_acc else None,
                        "status": ver.get("status") if has_acc else None,
                        "reason": ver.get("reason") if has_acc else None,
                        "verification_level": actual_lvl if has_acc else None,
                        "error": s["error"],
                        "elapsed_ms": s["elapsed_ms"],
                        "bytes_read": ver.get("bytesRead") if has_acc else None,
                        "evidence_tokens": ver.get("evidenceTokens") if has_acc else None,
                    })

        # Historical fixed regressions & scoped contract checks on candidate_on
        hist_reqs = _to_rpc_requests(archive_spec["historical_regressions"])
        hist_res = run_mcp(
            node_bin, cand_rt, stores_by_rt[cand_rt.name], hist_reqs, cwd=ws_dir,
            extra_args=["--evidence-verify"], request_timeout_s=req_timeout, run_timeout_s=run_timeout,
        )
        hist_summary = []
        for h, hs in zip(archive_spec["historical_regressions"], hist_res["samples"]):
            ver = hs.get("verification") or {}
            hist_summary.append({
                "id": h["id"],
                "query": h["query"],
                "candidate_hits": hs["hit_ids"],
                "c2_status": ver.get("status"),
                "c2_reason": ver.get("reason"),
                "c2_accepted": bool(ver.get("accepted")),
                "error": hs["error"],
            })

        scope_reqs = _to_rpc_requests(archive_spec["scoped_contract_checks"])
        scope_res = run_mcp(
            node_bin, cand_rt, stores_by_rt[cand_rt.name], scope_reqs, cwd=ws_dir,
            extra_args=["--evidence-verify"], request_timeout_s=req_timeout, run_timeout_s=run_timeout,
        )
        scope_false_accept = 0
        scope_pos_ok = 0
        scope_errors = 0
        for sq, ss in zip(archive_spec["scoped_contract_checks"], scope_res["samples"]):
            if ss["error"] is not None:
                scope_errors += 1
                continue
            ver = ss.get("verification") or {}
            if sq["expected_accepted"]:
                scope_pos_ok += int(bool(ver.get("accepted")))
            else:
                scope_false_accept += int(bool(ver.get("accepted")))

    base_samples = [s for s in all_raw_samples if s["arm"] == "B66"]
    split_reports: dict[str, dict[str, Any]] = {}
    for sp in sorted(selected_splits):
        sp_items = [e for e in eval_items if e["split"] == sp]
        split_reports[sp] = {}
        for arm_name, _, _, has_acc, ver_lvl in arm_defs:
            arm_s = [s for s in all_raw_samples if s["arm"] == arm_name]
            observed_levels = {s["verification_level"] for s in arm_s if s.get("verification_level")}
            eff_lvl = "ablation" if "ablation" in observed_levels else (ver_lvl if has_acc else None)
            split_reports[sp][arm_name] = score_split_strict(
                arm_s, base_samples, sp_items, has_acceptance_layer=has_acc, verification_level=eff_lvl
            )

    target_gate_split = "holdout" if "holdout" in split_reports else "dev"
    required_arms = ["B66", f"{cand_rt_name}_off", f"{cand_rt_name}_on"]
    report: dict[str, Any] = {
        "schema_version": "memex-v067-evidence-eval-2.0",
        "dataset_exposure_status": "exposed_regression_unscoped_evidence_v1",
        "protocol_sha256": actual_proto_sha,
        "expected_protocol_sha256": expected_proto_sha,
        "runtimes": runtime_receipts,
        "store_receipts": store_receipts,
        "required_arms": required_arms,
        "leakage_audit": leakage_audit,
        "archive_records": len(archive_spec["records"]),
        "rounds": args.rounds,
        "stage_resources": stage_resources,
        "splits": split_reports,
        "historical_regressions": hist_summary,
        "scoped_contract": {
            "total": len(archive_spec["scoped_contract_checks"]),
            "negative_checks": sum(1 for s in archive_spec["scoped_contract_checks"] if not s["expected_accepted"]),
            "false_acceptances": scope_false_accept,
            "positive_checks": sum(1 for s in archive_spec["scoped_contract_checks"] if s["expected_accepted"]),
            "positive_supported": scope_pos_ok,
            "error_count": scope_errors,
        },
    }
    gate_eval = evaluate_release_gates(
        report,
        {
            "target_split": target_gate_split,
            "baseline_arm": "B66",
            "candidate_off_arm": f"{cand_rt_name}_off",
            "candidate_on_arm": f"{cand_rt_name}_on",
        },
    )
    if any(h["c2_accepted"] or h["error"] is not None for h in hist_summary):
        gate_eval["passed"] = False
        gate_eval["failures"].append("historical_regression_failed")
    if scope_errors > 0:
        gate_eval["passed"] = False
        gate_eval["failures"].append(f"scoped_contract_errors:{scope_errors}")
    report["gate_evaluation"] = gate_eval

    if args.out_dir is not None:
        out_dir = args.out_dir.resolve()
        out_dir.mkdir(parents=True, exist_ok=True)
        with (out_dir / "raw-samples.jsonl").open("w", encoding="utf-8") as fh:
            for row in all_raw_samples:
                fh.write(json.dumps(row, ensure_ascii=False) + "\n")
        (out_dir / "summary.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        (out_dir / "results.md").write_text(render_v067_regression_md(report), encoding="utf-8")

    print(json.dumps({
        "dataset_exposure_status": report["dataset_exposure_status"],
        "target_split": target_gate_split,
        "gate_evaluation": gate_eval,
        "candidate_on": split_reports[target_gate_split][f"{cand_rt_name}_on"],
    }, ensure_ascii=False, indent=2))

    if not gate_eval["passed"] and not args.no_gate_exit:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
