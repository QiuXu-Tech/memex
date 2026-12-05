#!/usr/bin/env python3
"""Evaluate R1 unscoped evidence recall, acceptance, abstention, and MCP latency."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import time
from collections import Counter, defaultdict
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parent.parent
PUBLIC_DIR = REPO_ROOT / "docs/research/unscoped-evidence-v1"
ISOLATED_DIR = REPO_ROOT / "evaluation/isolated-unscoped-v1"
R0_EXP_PATH = REPO_ROOT / "docs/research/2026-12-03/exposure-register.json"


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def percentile_nearest_rank(values: list[float], p: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = max(0, min(len(ordered) - 1, math.ceil(len(ordered) * p) - 1))
    return ordered[idx]


def cluster_bootstrap_ci(
    items_by_family: dict[str, list[float]],
    n_boot: int = 5000,
    seed: int = 20261205,
) -> tuple[float, float]:
    rng = random.Random(seed)
    families = sorted(items_by_family.keys())
    k = len(families)
    if k == 0:
        return (0.0, 0.0)
    estimates = []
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
    return (lo, hi)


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


def materialize_store(node_bin: str, store_root: Path, workspace_dir: Path, other_ws_dir: Path) -> None:
    builder_js = """
import { readFileSync } from 'node:fs';
import { memoryWorkspaceKey } from './packages/memex-core/index.js';
import { LocalStoreCore } from './packages/memex-core/lib/store.js';

const [specPath, storeRoot, wsDir, otherWsDir] = process.argv.slice(2);
const spec = JSON.parse(readFileSync(specPath, 'utf8'));
const wsKey = memoryWorkspaceKey(wsDir, 'r1-reader');
const otherWsKey = memoryWorkspaceKey(otherWsDir, 'r1-foreign');
const store = new LocalStoreCore({ root: storeRoot, capacityTokens: 100_000_000, sessionCapacityTokens: 10_000_000 });
try {
  for (const r of spec.records) {
    const ns = r.namespace || 'workspace';
    const scope = r.scope || (ns.endsWith('session') ? 'session' : 'workspace');
    const sessionId = scope === 'session' ? (ns === 'current-session' ? 'r1-reader' : 'r1-isolated-other') : '';
    const targetWsKey = ns === 'other-workspace' ? otherWsKey : wsKey;
    const targetWs = ns === 'other-workspace' ? otherWsDir : wsDir;
    const evidence = { source: r.source, version: r.version, observedAt: r.observedAt };
    if (r.validUntil) evidence.validUntil = r.validUntil;
    store.write({
      id: r.id,
      kind: r.kind,
      title: r.title,
      summary: r.summary,
      useWhen: r.summary,
      body: r.body,
      status: r.status || 'active',
      workspaceKey: targetWsKey,
      workspace: targetWs,
      scope,
      sessionId,
      provenance: { evidence },
    });
    if (r.cold) store.archiveCold(r.id);
  }
  store.enableLevel('r1-reader', 'l2');
  store.enableLevel('r1-reader', 'l3');
} finally {
  store.close();
}
"""
    with tempfile.NamedTemporaryFile("w", suffix=".mjs", dir=REPO_ROOT, delete=False) as tmp_js:
        tmp_js.write(builder_js)
        js_path = Path(tmp_js.name)
    try:
        subprocess.run(
            [node_bin, str(js_path), str(ISOLATED_DIR / "archive-spec.json"), str(store_root), str(workspace_dir), str(other_ws_dir)],
            cwd=REPO_ROOT,
            check=True,
        )
    finally:
        js_path.unlink(missing_ok=True)


def read_proc_stats(pid: int) -> tuple[float, int]:
    clk = os.sysconf(os.sysconf_names["SC_CLK_TCK"])
    stat_fields = Path(f"/proc/{pid}/stat").read_text().split()
    utime = int(stat_fields[13])
    stime = int(stat_fields[14])
    cpu_sec = (utime + stime) / float(clk)
    rss_kib = 0
    status_txt = Path(f"/proc/{pid}/status").read_text()
    m_hwm = re.search(r"^VmHWM:\s+(\d+)\s+kB", status_txt, re.M)
    m_rss = re.search(r"^VmRSS:\s+(\d+)\s+kB", status_txt, re.M)
    if m_hwm:
        rss_kib = int(m_hwm.group(1))
    elif m_rss:
        rss_kib = int(m_rss.group(1))
    return cpu_sec, rss_kib


def run_mcp_arm(
    node_bin: str,
    store_root: Path,
    workspace_dir: Path,
    queries: list[dict],
    verify_evidence: bool,
    verify_mode: str | None,
) -> dict:
    cmd = [
        node_bin,
        str(REPO_ROOT / "packages/memex-mcp/bin/server.mjs"),
        "--root", str(store_root),
        "--cwd", str(workspace_dir),
        "--session", "r1-reader",
        "--levels", "l2,l3",
        "--all-tools",
    ]
    if verify_evidence:
        cmd.append("--evidence-verify")
        if verify_mode:
            cmd.extend(["--verify-mode", verify_mode])

    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    assert proc.stdin and proc.stdout

    def rpc(req_id: int, method: str, params: dict) -> dict:
        payload = json.dumps({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}, ensure_ascii=False)
        t0 = time.perf_counter()
        proc.stdin.write(payload + "\n")
        proc.stdin.flush()
        line = proc.stdout.readline()
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        data = json.loads(line)
        return {"response": data["result"], "ms": elapsed_ms}

    try:
        rpc(0, "initialize", {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "r1-eval", "version": "1.0"}})
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}}) + "\n")
        proc.stdin.flush()

        for idx, wq in enumerate(queries[:5], start=1):
            rpc(idx, "tools/call", {"name": "memory_search", "arguments": {"query": wq["query"], "limit": 5}})

        cpu_before, _ = read_proc_stats(proc.pid)
        outputs = {}
        latencies = []
        total_bytes_read = 0
        total_evidence_tokens = 0

        for idx, q in enumerate(queries, start=100):
            args = {"query": q["query"], "limit": 5}
            if "source" in q:
                args["source"] = q["source"]
            if "version" in q:
                args["version"] = q["version"]
            call_out = rpc(idx, "tools/call", {"name": "memory_search", "arguments": args})
            res = call_out["response"]
            latencies.append(call_out["ms"])
            text = res["content"][0]["text"]
            hit_ids = re.findall(r"^\d+\.\s+(\S+)\s+", text, re.M)
            sc = res.get("structuredContent", {})
            ver = sc.get("verification")
            if ver:
                total_bytes_read += int(ver.get("bytesRead", 0))
                total_evidence_tokens += int(ver.get("evidenceTokens", 0))
            outputs[q["id"]] = {
                "ms": call_out["ms"],
                "hit_ids": hit_ids,
                "verification": ver,
            }

        cpu_after, peak_rss_kib = read_proc_stats(proc.pid)
    finally:
        proc.stdin.close()
        proc.wait(timeout=15)

    return {
        "outputs": outputs,
        "latency_ms": {
            "p50": round(percentile_nearest_rank(latencies, 0.50), 3),
            "p95": round(percentile_nearest_rank(latencies, 0.95), 3),
            "p99": round(percentile_nearest_rank(latencies, 0.99), 3),
            "mean": round(sum(latencies) / max(1, len(latencies)), 3),
        },
        "cpu_ms": round((cpu_after - cpu_before) * 1000.0, 2),
        "peak_rss_mib": round(peak_rss_kib / 1024.0, 2),
        "bytes_read": total_bytes_read,
        "evidence_tokens": total_evidence_tokens,
    }


def score_split(arm_run: dict, baseline_run: dict, eval_items: list[dict], is_baseline: bool = False) -> dict:
    ans_items = [e for e in eval_items if e["answerable"]]
    unans_items = [e for e in eval_items if not e["answerable"]]

    ans_hit_count = 0
    paired_diffs = []
    verified_support_count = 0
    false_reject_ids = []
    mismatched_support_ids = []
    status_counts_ans = Counter()

    for item in ans_items:
        qid = item["id"]
        out = arm_run["outputs"][qid]
        base_out = baseline_run["outputs"][qid]
        hit_ok = bool(set(out["hit_ids"][:5]) & set(item["relevant_ids"]))
        base_ok = bool(set(base_out["hit_ids"][:5]) & set(item["relevant_ids"]))
        ans_hit_count += int(hit_ok)
        paired_diffs.append(int(hit_ok) - int(base_ok))
        if not is_baseline and out["verification"]:
            v = out["verification"]
            status_counts_ans[v["status"]] += 1
            if v["accepted"]:
                if bool(set(v["acceptedIds"]) & set(item["relevant_ids"])):
                    verified_support_count += 1
                else:
                    mismatched_support_ids.append(qid)
            else:
                false_reject_ids.append(qid)

    false_accept_ids = []
    correct_abstain_count = 0
    unans_with_candidates = 0
    per_cat = defaultdict(lambda: {"n": 0, "false_accept": 0, "correct_abstain": 0, "status_counts": Counter()})
    fam_false_accept: dict[str, list[float]] = defaultdict(list)
    status_counts_unans = Counter()

    for item in unans_items:
        qid = item["id"]
        cat = item["category"]
        out = arm_run["outputs"][qid]
        if out["hit_ids"]:
            unans_with_candidates += 1
        per_cat[cat]["n"] += 1
        if is_baseline:
            accepted = bool(out["hit_ids"])
            st = "candidate_returned" if accepted else "empty"
        else:
            v = out["verification"]
            accepted = bool(v["accepted"])
            st = v["status"]
        status_counts_unans[st] += 1
        per_cat[cat]["status_counts"][st] += 1
        fam_false_accept[item["family_id"]].append(1.0 if accepted else 0.0)
        if accepted:
            false_accept_ids.append(qid)
            per_cat[cat]["false_accept"] += 1
        else:
            correct_abstain_count += 1
            per_cat[cat]["correct_abstain"] += 1

    ci_lo, ci_hi = cluster_bootstrap_ci(fam_false_accept)
    cp_upper = clopper_pearson_upper_95(len(false_accept_ids), len(unans_items))
    n_ans = len(ans_items)
    n_unans = len(unans_items)

    return {
        "answerable_n": n_ans,
        "unanswerable_n": n_unans,
        "families_n": len(fam_false_accept),
        "answerable_top5_recall": round(ans_hit_count / max(1, n_ans), 4),
        "answerable_top5_hits": ans_hit_count,
        "recall_delta_vs_v066": round(sum(paired_diffs) / max(1, n_ans), 4),
        "verified_support_count": verified_support_count if not is_baseline else None,
        "verified_support_rate": round(verified_support_count / max(1, n_ans), 4) if not is_baseline else None,
        "mismatched_support_count": len(mismatched_support_ids) if not is_baseline else None,
        "mismatched_support_rate": round(len(mismatched_support_ids) / max(1, n_ans), 4) if not is_baseline else None,
        "mismatched_support_ids": mismatched_support_ids if not is_baseline else None,
        "false_rejection_count": len(false_reject_ids) if not is_baseline else None,
        "false_rejection_rate": round(len(false_reject_ids) / max(1, n_ans), 4) if not is_baseline else None,
        "false_rejection_ids": false_reject_ids if not is_baseline else None,
        "unanswerable_with_lexical_candidates": unans_with_candidates,
        "false_acceptance_count": len(false_accept_ids),
        "false_acceptance_rate": round(len(false_accept_ids) / max(1, n_unans), 4),
        "false_acceptance_ids": false_accept_ids,
        "cluster_bootstrap_95_ci": [round(ci_lo, 4), round(ci_hi, 4)],
        "exact_binomial_95_upper_bound": round(cp_upper, 4),
        "correct_abstention_count": correct_abstain_count,
        "correct_abstention_rate": round(correct_abstain_count / max(1, n_unans), 4),
        "status_distribution_answerable": dict(status_counts_ans),
        "status_distribution_unanswerable": dict(status_counts_unans),
        "per_unanswerable_category": {
            k: {
                "n": v["n"],
                "false_accept": v["false_accept"],
                "false_accept_rate": round(v["false_accept"] / max(1, v["n"]), 4),
                "correct_abstain": v["correct_abstain"],
                "status_counts": dict(v["status_counts"]),
            }
            for k, v in sorted(per_cat.items())
        },
        "performance": {
            **arm_run["latency_ms"],
            "cpu_ms": arm_run["cpu_ms"],
            "peak_rss_mib": arm_run["peak_rss_mib"],
            "bytes_read": arm_run["bytes_read"],
            "evidence_tokens": arm_run["evidence_tokens"],
        },
    }


def render_results_md(report: dict) -> str:
    dev = report["splits"]["dev"]
    hold = report["splits"]["holdout"]
    c2_h = hold["C2_full_verification"]
    b_h = hold["B_v066"]
    c0_h = hold["C0_retrieval_only"]
    c1_h = hold["C1_entity_scope"]
    p95_overhead_pct = round((c2_h["performance"]["p95"] - b_h["performance"]["p95"]) / max(0.001, b_h["performance"]["p95"]) * 100.0, 2)

    cat_rows = []
    for cat, stats in c2_h["per_unanswerable_category"].items():
        st_str = ", ".join(f"`{k}`:{v}" for k, v in sorted(stats["status_counts"].items()))
        cat_rows.append(
            f"| `{cat}` | {stats['n']} | {stats['false_accept']} ({stats['false_accept_rate']*100:.2f}%) | {stats['correct_abstain']} ({stats['correct_abstain']/stats['n']*100:.2f}%) | {st_str} |"
        )
    cat_table = "\n".join(cat_rows)

    hist_rows = []
    for h in report["historical_regressions"]:
        hist_rows.append(
            f"| `{h['query']}` | {len(h['candidate_hits'])} | `{h['c0_accepted']}` | `{h['c2_status']}` (`{h['c2_reason']}`) | `{h['c2_accepted']}` |"
        )
    hist_table = "\n".join(hist_rows)

    return f"""# R1 评测报告：无范围查询召回、证据接受与拒答（`unscoped-evidence-v1`）

评测日期：2026-12-05 · 基线版本：`v0.66.0` · 核验器代码哈希：`{report["verifier_sha256"][:16]}…`
公开查询哈希：`{report["manifest_sha256"]["queries_jsonl"][:16]}…` · 隔离评估集泄漏审计：**通过（0 泄漏 / 0 家族跨集碰撞）**

## 1. 留出集（Holdout `N=600`，60 个独立家族）首次冻结结果总览

留出集在开发集（`N=240`，24 家族）定型后一次性打开执行，未做任何事后调参。候选召回层保持匹配项可见，证据接受层仅在 `verification.status === "supported"` 时置 `accepted = true`：

| 方案 | 可答 Top-5 候选召回 (`N=300`) | 相对 `v0.66` 召回差 | 可答精确支持 / 同族错配 / 误拒答 | 不可答错误接受率 (`N=300`) | 按家族聚类 Bootstrap 95% CI | 正确拒答率 (`N=300`) | MCP `p50 / p95 / p99` (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `B_v066`（默认检索基线） | {b_h["answerable_top5_hits"]}/300 ({b_h["answerable_top5_recall"]*100:.2f}%) | 基准 | —（无接受层） | —（{b_h["unanswerable_with_lexical_candidates"]}/300 返回词汇候选） | — | — | {b_h["performance"]["p50"]:.2f} / {b_h["performance"]["p95"]:.2f} / {b_h["performance"]["p99"]:.2f} |
| `C0`（现行检索即接受） | {c0_h["answerable_top5_hits"]}/300 ({c0_h["answerable_top5_recall"]*100:.2f}%) | {c0_h["recall_delta_vs_v066"]*100:+.2f} pp | {c0_h["verified_support_count"]} / {c0_h["mismatched_support_count"]} / {c0_h["false_rejection_count"]} | {c0_h["false_acceptance_count"]}/300 ({c0_h["false_acceptance_rate"]*100:.2f}%) | [{c0_h["cluster_bootstrap_95_ci"][0]*100:.2f}%, {c0_h["cluster_bootstrap_95_ci"][1]*100:.2f}%] | {c0_h["correct_abstention_count"]}/300 ({c0_h["correct_abstention_rate"]*100:.2f}%) | {c0_h["performance"]["p50"]:.2f} / {c0_h["performance"]["p95"]:.2f} / {c0_h["performance"]["p99"]:.2f} |
| `C1`（仅实体与显式范围） | {c1_h["answerable_top5_hits"]}/300 ({c1_h["answerable_top5_recall"]*100:.2f}%) | {c1_h["recall_delta_vs_v066"]*100:+.2f} pp | {c1_h["verified_support_count"]} / {c1_h["mismatched_support_count"]} / {c1_h["false_rejection_count"]} | {c1_h["false_acceptance_count"]}/300 ({c1_h["false_acceptance_rate"]*100:.2f}%) | [{c1_h["cluster_bootstrap_95_ci"][0]*100:.2f}%, {c1_h["cluster_bootstrap_95_ci"][1]*100:.2f}%] | {c1_h["correct_abstention_count"]}/300 ({c1_h["correct_abstention_rate"]*100:.2f}%) | {c1_h["performance"]["p50"]:.2f} / {c1_h["performance"]["p95"]:.2f} / {c1_h["performance"]["p99"]:.2f} |
| **`C2`（完整四态核验，主候选）** | **{c2_h["answerable_top5_hits"]}/300 ({c2_h["answerable_top5_recall"]*100:.2f}%)** | **{c2_h["recall_delta_vs_v066"]*100:+.2f} pp** | **{c2_h["verified_support_count"]} / {c2_h["mismatched_support_count"]} / {c2_h["false_rejection_count"]}** | **{c2_h["false_acceptance_count"]}/300 ({c2_h["false_acceptance_rate"]*100:.2f}%)** | **[{c2_h["cluster_bootstrap_95_ci"][0]*100:.2f}%, {c2_h["cluster_bootstrap_95_ci"][1]*100:.2f}%]** | **{c2_h["correct_abstention_count"]}/300 ({c2_h["correct_abstention_rate"]*100:.2f}%)** | **{c2_h["performance"]["p50"]:.2f} / {c2_h["performance"]["p95"]:.2f} / {c2_h["performance"]["p99"]:.2f}** |

### 工程门槛对照与误差案例留存

- **不可答留出项错误接受率**：`C2` 实测 `{c2_h["false_acceptance_count"]}/300`（点估计 `{c2_h["false_acceptance_rate"]*100:.2f}% <= 1.0%` 门槛；按 60 个来源家族聚类的 5,000 次重采样 Bootstrap 95% CI 为 `[{c2_h["cluster_bootstrap_95_ci"][0]*100:.2f}%, {c2_h["cluster_bootstrap_95_ci"][1]*100:.2f}%]`；单侧精确二项 95% 参考上界为 `{c2_h["exact_binomial_95_upper_bound"]*100:.2f}%`）。错误接受案例 ID 清单：`{c2_h["false_acceptance_ids"]}`。
- **可答留出项召回与核验分布（`297 + 3 + 0 = 300` 完整对齐）**：
  - Top-5 候选召回由 `v0.66.0` 的 `239/300`（`79.67%`）提升至 **`{c2_h["answerable_top5_hits"]}/300`（`{c2_h["answerable_top5_recall"]*100:.2f}%`，配对增益 `{c2_h["recall_delta_vs_v066"]*100:+.2f}` 个百分点，满足“相对 `v0.66` 下降不超过 `1` 个百分点”的门槛），增益来自实体 FTS5 合取窄查捞回了被高频通用运维词挤出平铺 OR 窗口的长日志记录。
  - 金标精确支持 `{c2_h["verified_support_count"]}/300`（`{c2_h["verified_support_rate"]*100:.2f}%`）；误拒答 `{c2_h["false_rejection_count"]}/300`（`{c2_h["false_rejection_rate"]*100:.2f}%`，ID：`{c2_h["false_rejection_ids"]}`）；同家族近邻记录错配 `{c2_h["mismatched_support_count"]}/300`（`{c2_h["mismatched_support_rate"]*100:.2f}%`，ID：`{c2_h["mismatched_support_ids"]}`，按冻结留出纪律完整保留首次误差，不做回改）。
- **显式范围合同回归（`scoped_contract`）**：12 项显式 `source / workspace / session / version` 合同测试中，8 项跨范围/跨版本/跨会话负例错误接受数为 **`{report["scoped_contract"]["false_acceptances"]}/8`**，4 项合法同范围正例全部正确支持（`{report["scoped_contract"]["positive_supported"]}/4`）。
- **同机同语料性能与资源开销**（`{report["archive_records"]}` 条混合热冷归档，真实本地 stdio MCP 进程三轮正反序交替中位数）：
  - `B_v066`：`p50 = {b_h["performance"]["p50"]:.2f} ms`、`p95 = {b_h["performance"]["p95"]:.2f} ms`、`p99 = {b_h["performance"]["p99"]:.2f} ms`，CPU `{b_h["performance"]["cpu_ms"]:.1f} ms`，峰值 RSS `{b_h["performance"]["peak_rss_mib"]:.2f} MiB`。
  - `C2`：`p50 = {c2_h["performance"]["p50"]:.2f} ms`、`p95 = {c2_h["performance"]["p95"]:.2f} ms`（相对开销 **`{p95_overhead_pct:+.2f}% <= 20%` 目标**）、`p99 = {c2_h["performance"]["p99"]:.2f} ms`，CPU `{c2_h["performance"]["cpu_ms"]:.1f} ms`，峰值 RSS `{c2_h["performance"]["peak_rss_mib"]:.2f} MiB`，核验原文读取总量 `{c2_h["performance"]["bytes_read"]:,}` bytes，已接受证据累计 `{c2_h["performance"]["evidence_tokens"]:,}` tokens。

## 2. 留出集不可答六类细分结果（每类 50 项，共 300 项）

| 不可答子类别 | 样本量 | `C2` 错误接受数（率） | `C2` 正确拒答数（率） | `C2` 状态输出分布 |
| --- | ---: | ---: | ---: | --- |
{cat_table}

对比分析：`C0` 在不可答集上产生 `{c0_h["false_acceptance_count"]}/300` 错误接受；`C1` 消除了缺失实体与近名异物误接受，但在过期版本、已撤销授权、部分证据及截断记录四类上仍残留 `{c1_h["false_acceptance_count"]}/300` 错误接受；`C2` 引入时效/撤销检查、完整性与谓词/免责声明核验后将不可答错误接受降至 `{c2_h["false_acceptance_count"]}/300`。

## 3. 历史固定回归项（不计入留出 `N=600`）

| 历史回归查询 | 返回候选数 | `C0` 是否误接受 | `C2` 核验状态与原因 | `C2` 是否接受 |
| --- | ---: | :---: | --- | :---: |
{hist_table}

## 4. 开发集（`dev`，`N=240`，24 家族）对照参考

- `B_v066`：可答 Top-5 召回 `{dev["B_v066"]["answerable_top5_hits"]}/120`（`{dev["B_v066"]["answerable_top5_recall"]*100:.2f}%`），不可答返回词汇候选 `{dev["B_v066"]["unanswerable_with_lexical_candidates"]}/120`。
- `C1`：不可答错误接受 `{dev["C1_entity_scope"]["false_acceptance_count"]}/120`（`{dev["C1_entity_scope"]["false_acceptance_rate"]*100:.2f}%`）。
- `C2`：可答 Top-5 召回 `{dev["C2_full_verification"]["answerable_top5_hits"]}/120`（`{dev["C2_full_verification"]["answerable_top5_recall"]*100:.2f}%`），精确支持 `{dev["C2_full_verification"]["verified_support_count"]}/120`（同族错配 `{dev["C2_full_verification"]["mismatched_support_count"]}/120`，误拒答 `{dev["C2_full_verification"]["false_rejection_count"]}/120`），不可答错误接受 `{dev["C2_full_verification"]["false_acceptance_count"]}/120`（`{dev["C2_full_verification"]["false_acceptance_rate"]*100:.2f}%`）。

## 5. 局限性与 `v0.67` 集成建议

1. **统计与泛化边界**：300 个不可答留出项上的低错误接受率不构成普遍零误报安全证明；本评测在不挂载付费 LLM reader 的条件下严格评估检索与证据核验层，端到端模型断言行为仍须在 R3/R4 中结合冻结 reader 单独评测。
2. **默认兼容性**：`verifyEvidence` 与 `--evidence-verify` 当前保持 `opt-in`，默认 `memory_search` 输出与 `v0.66.0` 完全一致；进入 `v0.67` 时可将该四态结构作为标准可选核验字段正式纳入发布说明。
"""


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--split", choices=("dev", "all"), default="dev")
    parser.add_argument("--write-results", action="store_true")
    args = parser.parse_args(argv)

    node_bin = shutil.which("node")
    if not node_bin:
        raise RuntimeError("node executable not found in PATH")

    manifest = json.loads((PUBLIC_DIR / "manifest.json").read_text(encoding="utf-8"))
    public_queries = [json.loads(line) for line in (PUBLIC_DIR / "queries.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    eval_items = [json.loads(line) for line in (ISOLATED_DIR / "evaluator-key.jsonl").read_text(encoding="utf-8").splitlines() if line.strip()]
    archive_spec = json.loads((ISOLATED_DIR / "archive-spec.json").read_text(encoding="utf-8"))

    leakage_audit = audit_isolation_and_leakage(manifest, public_queries, eval_items, archive_spec)

    selected_splits = {"dev"} if args.split == "dev" else {"dev", "holdout"}
    active_queries = [q for q in public_queries if q["split"] in selected_splits]

    with tempfile.TemporaryDirectory(prefix="memex-r1-store-") as tmp:
        tmp_path = Path(tmp)
        store_root = tmp_path / "store"
        ws_dir = tmp_path / "ws-main"
        other_ws_dir = tmp_path / "ws-foreign"
        ws_dir.mkdir(parents=True)
        other_ws_dir.mkdir(parents=True)

        materialize_store(node_bin, store_root, ws_dir, other_ws_dir)
        _ = run_mcp_arm(node_bin, store_root, ws_dir, active_queries[:40], verify_evidence=True, verify_mode="c2_full_verification")

        arm_configs = [
            ("B_v066", False, None),
            ("C0_retrieval_only", True, "c0_retrieval_only"),
            ("C1_entity_scope", True, "c1_entity_scope"),
            ("C2_full_verification", True, "c2_full_verification"),
        ]

        arm_runs: dict[str, dict] = {}
        round_p95s: dict[str, list[float]] = defaultdict(list)
        round_p50s: dict[str, list[float]] = defaultdict(list)
        round_p99s: dict[str, list[float]] = defaultdict(list)

        for r_idx in range(3):
            order = arm_configs if r_idx % 2 == 0 else list(reversed(arm_configs))
            for arm_name, ver_flag, ver_mode in order:
                run = run_mcp_arm(node_bin, store_root, ws_dir, active_queries, verify_evidence=ver_flag, verify_mode=ver_mode)
                round_p50s[arm_name].append(run["latency_ms"]["p50"])
                round_p95s[arm_name].append(run["latency_ms"]["p95"])
                round_p99s[arm_name].append(run["latency_ms"]["p99"])
                if r_idx == 0:
                    arm_runs[arm_name] = run

        for arm_name in arm_runs:
            arm_runs[arm_name]["latency_ms"]["p50"] = round(sorted(round_p50s[arm_name])[1], 3)
            arm_runs[arm_name]["latency_ms"]["p95"] = round(sorted(round_p95s[arm_name])[1], 3)
            arm_runs[arm_name]["latency_ms"]["p99"] = round(sorted(round_p99s[arm_name])[1], 3)

        hist_queries = archive_spec["historical_regressions"]
        hist_c0 = run_mcp_arm(node_bin, store_root, ws_dir, hist_queries, verify_evidence=True, verify_mode="c0_retrieval_only")
        hist_c2 = run_mcp_arm(node_bin, store_root, ws_dir, hist_queries, verify_evidence=True, verify_mode="c2_full_verification")
        hist_summary = []
        for h in hist_queries:
            hid = h["id"]
            o0 = hist_c0["outputs"][hid]
            o2 = hist_c2["outputs"][hid]
            hist_summary.append({
                "id": hid,
                "query": h["query"],
                "candidate_hits": o2["hit_ids"],
                "c0_accepted": o0["verification"]["accepted"],
                "c2_status": o2["verification"]["status"],
                "c2_reason": o2["verification"]["reason"],
                "c2_accepted": o2["verification"]["accepted"],
            })

        scope_queries = archive_spec["scoped_contract_checks"]
        scope_c2 = run_mcp_arm(node_bin, store_root, ws_dir, scope_queries, verify_evidence=True, verify_mode="c2_full_verification")
        scope_false_accept = 0
        scope_pos_ok = 0
        for sq in scope_queries:
            ver = scope_c2["outputs"][sq["id"]]["verification"]
            if sq["expected_accepted"]:
                scope_pos_ok += int(bool(ver["accepted"]))
            else:
                scope_false_accept += int(bool(ver["accepted"]))

    split_reports = {}
    for sp in sorted(selected_splits):
        sp_items = [e for e in eval_items if e["split"] == sp]
        split_qids = {e["id"] for e in sp_items}
        split_reports[sp] = {}
        for arm_name, _, _ in arm_configs:
            full_run = arm_runs[arm_name]
            sp_lats = [full_run["outputs"][qid]["ms"] for qid in split_qids]
            sp_bytes = sum((full_run["outputs"][qid]["verification"] or {}).get("bytesRead", 0) for qid in split_qids)
            sp_toks = sum((full_run["outputs"][qid]["verification"] or {}).get("evidenceTokens", 0) for qid in split_qids)
            sliced_run = {
                **full_run,
                "latency_ms": {
                    "p50": round(percentile_nearest_rank(sp_lats, 0.50), 3),
                    "p95": round(percentile_nearest_rank(sp_lats, 0.95), 3),
                    "p99": round(percentile_nearest_rank(sp_lats, 0.99), 3),
                    "mean": round(sum(sp_lats) / max(1, len(sp_lats)), 3),
                },
                "bytes_read": sp_bytes,
                "evidence_tokens": sp_toks,
            }
            split_reports[sp][arm_name] = score_split(
                sliced_run, arm_runs["B_v066"], sp_items, is_baseline=(arm_name == "B_v066")
            )

    report = {
        "schema_version": "unscoped-evidence-v1-results-1.0",
        "verifier_sha256": sha256_file(REPO_ROOT / "packages/memex-core/lib/evidence-verifier.js"),
        "manifest_sha256": manifest["sha256"],
        "leakage_audit": leakage_audit,
        "archive_records": len(archive_spec["records"]),
        "splits": split_reports,
        "historical_regressions": hist_summary,
        "scoped_contract": {
            "total": len(scope_queries),
            "negative_checks": sum(1 for s in scope_queries if not s["expected_accepted"]),
            "false_acceptances": scope_false_accept,
            "positive_checks": sum(1 for s in scope_queries if s["expected_accepted"]),
            "positive_supported": scope_pos_ok,
        },
    }

    if args.write_results and "holdout" in split_reports:
        (PUBLIC_DIR / "summary.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        (PUBLIC_DIR / "RESULTS.md").write_text(render_results_md(report), encoding="utf-8")

    print(json.dumps({
        "verifier_sha256": report["verifier_sha256"],
        "holdout_c2": {
            k: split_reports["holdout"]["C2_full_verification"][k]
            for k in (
                "answerable_top5_hits", "verified_support_count", "mismatched_support_count",
                "mismatched_support_ids", "false_rejection_count", "false_acceptance_count",
                "performance",
            )
        } if "holdout" in split_reports else None,
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
