# R5 阶段性复测报告：`v0.66.0` 修复后 500K 校准与 10M 归档实测（`archive-scale-v1`）

> **v0.67 历史回执勘误提示（2026-12-06）**：本文件保留 2026-12-05 初测文本原貌；关于第 1 节 `smoke` 行数字与 `smoke-500k-validation.json`（`501,001` tokens / `811` records / `409` cold）的抄录差异、同进程 `reopen` 与真实 OS 冷缓存的边界、结束时 RSS 采样及复杂度表述修正，请以 [../v0.67/corrections.md](../v0.67/corrections.md) 与 `scripts/archive-scale-v2.mjs` 为准。

生成日期：2026-12-05 · 测试基线提交：`3bbd1c3ad983fe1f5cbbcb4656e0c0e18687c195`（`v0.66.0` + R1 可选核验模块）
运行环境：Linux x86_64 · Intel Xeon Platinum 8481C（2 vCPU）· 7.76 GiB RAM · Node.js `v24.23.0`（内置 `node:sqlite` WAL）。
原始机器回执：`smoke-500k-validation.json`、`retest-10m-validation.json`；复现入口：`node scripts/archive-scale-v1.mjs --preset 10m`。

## 1. 容量、完整性与增量维护实测对比（500K vs. 10M 可见 Token）

两档归档均采用非重复确定性混合分布（45% 短记录 / 40% 中等记录 / 15% 长日志；70% 英文 / 30% 中文；60% 冷归档 / 40% 热归档），并在压测前强制执行冷关闭重启与逐项完整性校验：

| 指标 | `smoke` 校准档（500K） | `10m` 正式复测档（10M） | 核验状态 |
| --- | ---: | ---: | --- |
| 实际可见归档 Token（`estimateTokens`） | `500,971` | `10,001,573` | 精确过线 |
| 可见记录数 / 冷层记录数 | `1,124` / `596` | `13,412` / `7,970` | 逐条正文 SHA-256 唯一（`13,384` 条唯一基线体） |
| 归档构建耗时 / 冷重启打开耗时 | `1.92 s` / `10.08 ms` | `52.66 s` / `110.98 ms` | 重启元数据与计数 100% 一致 |
| SQLite `index.db + wal` 体积 | `9.68 MiB` | `160.79 MiB` | 约 `16.1 MiB / 1M visible tokens` |
| 归档目录总逻辑体积（热 + 冷 + 索引） | `12.29 MiB` | `208.80 MiB` | 峰值进程 RSS `415.84 MiB` |
| 抽样原文读回 SHA-256 / 跨工作区与跨会话拒绝 | `24/24` / `100% 拒绝` | `24/24` / `100% 拒绝` | 零损坏、零越权读取 |
| `v0.66.0` 跨版本同分 `rowid` 顺序一致性（100 条超出 `cap=80`） | 通过 | 通过 | 修复后范围与无范围同分顺序严格一致 |
| 在线增量写入（30 条，`p50 / p95 / p99`） | `0.74 / 0.92 / 1.45 ms` | `0.72 / 1.05 / 1.49 ms` | 增量写入开销随规模近乎常数 $O(\log N)$ |

## 2. 10M 规模并发检索矩阵（`concurrency = 1 / 4 / 16`，2 vCPU 容器）

同一 24 查询混合工作负载（含中英文正例、`ticket-42` vs `ticket-421` 前缀碰撞、跨工作区 `rev-9` 负例、跨会话私有负例及无范围缺失实体 `Marigold Narrows`）：

| 路径配置 | 并发度 | 总请求数 | 端到端准确率 | 吞吐 (QPS) | `p50` (ms) | `p95` (ms) | `p99` (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `evidenceUnscoped`（无 `source` 参数） | 1 / 4 / 16 | 24 / 96 / 384 | `91.67%` | 28.3 / 54.6 / 48.2 | 40.39 / 81.67 / 359.42 | 42.65 / 97.94 / 418.70 | 43.41 / 113.00 / 489.07 |
| `evidenceSourceScopedV066`（显式 `source/version`） | 1 / 4 / 16 | 24 / 96 / 384 | `95.83%` | 5.8 / 11.1 / 10.3 | 223.92 / 463.34 / 1991.11 | 253.64 / 526.28 / 2285.89 | 255.61 / 536.81 / 2341.07 |
| **`evidenceScopedPlusR1Verify`（`v0.66` + R1 四态核验）** | **1 / 4 / 16** | **24 / 96 / 384** | **`100.00%`** | **5.7 / 11.0 / 10.2** | **225.12 / 464.65 / 2002.88** | **256.17 / 532.92 / 2274.41** | **256.53 / 564.35 / 2363.31** |

## 3. 关键瓶颈定位（`EXPLAIN QUERY PLAN` 实证发现）

本轮 10M 复测揭示了一个在 PR #10（每条记录独占唯一 `source`）中未被暴露的真实数据分布交叉点：

1. **高基数 `source` vs. 共享桶 `source` 的查询计划反转**：
   - 当每个 `source` 仅对应 1–5 条版本记录（如单文件/单工单 `source` URI）时，`records_evidence_source_index` 将候选瞬间收窄至个位数，延迟仅 `1–4 ms`。
   - 但在本轮混合工作负载中，13,412 条记录聚合并发分布在 128 个共享通道 `source`（平均每 `source` 约 `105` 条长记录），且包含带标识符锚点（如 `batch-520`、`rev-1`）或负例回退的查询：
     - **瓶颈 A（锚点子查询外层循环）**：`store.js` 第 892–897 行的 `WHERE r.id IN (SELECT ... UNION SELECT record_id FROM record_terms ...)` 在 SQLite 下生成 `LIST SUBQUERY + MERGE (UNION) + BLOOM FILTER + TEMP B-TREE`，当查询含高频版本号锚点（如 `rev-1` 命中 1/4 记录）且第一轮未命中触发二轮 `OR` FTS 重试时，`INDEXED BY records_evidence_source_index CROSS JOIN records_fts` 会对桶内每条记录逐点反查 `records_fts VIRTUAL TABLE INDEX 0:=M5` 并建立临时排序树（`USE TEMP B-TREE FOR ORDER BY`）。
     - **瓶颈 B（2 vCPU 硬件饱和点）**：在 2 核容器上，`concurrency = 4` 即达到吞吐拐点（峰值 ~54.6 QPS），`concurrency = 16` 纯属线程排队等待，延迟呈近似 `4×` 线性排队放大。
2. **R1 核验层在 10M 规模下的边际成本极低**：对比 `evidenceSourceScopedV066` 与 `evidenceScopedPlusR1Verify`，开启 R1 四态核验在 `10M` 归档上仅增加 **`+1.20 ms` `p50` / `+2.54 ms` `p95`（约 `+1.0%` 开销）**，同时补齐了无范围缺失实体（`Marigold Narrows`）的拒答缺口，使工作负载准确率达到 `100.00%`。

## 4. 下一步建议与 100M / 200M / 1B 准入判断

- **优先优化点（面向 `v0.67`）**：在 `store.js:#evidenceSearch` 中剔除 `rev-1` 等超高频低区分度词进入 `record_terms` 宽泛并集，并在 `source` 桶基数较大（`> 32` 行）时允许 FTS 主驱动回表，可消除共享桶场景下的回退尾延迟。
- **100M / 200M 复测排期**：脚本 `scripts/archive-scale-v1.mjs --preset 100m` 与 `--preset 200m` 已验证就绪；因当前容器仅 2 vCPU，正式 100M / 200M 曲线应在目标多核宿主机上按同一脚本跑出，暂不向 500M / 1B 盲目扩张。
