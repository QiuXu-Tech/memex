# Memex v0.67 历史评测回执勘误与方法学修正记录（`corrections.md`）

日期：2026-12-06 · 关联版本计划：[v0.67.0-plan.zh-CN.md](../../releases/v0.67.0-plan.zh-CN.md)

遵循原始实验回执不可篡改原则，2026-12-05 提交的原始 JSON 与 Markdown 报告保留原貌，特此对其测量与统计口径中的已知缺陷作集中勘误，并在 v0.67 评测框架（`scripts/eval_support/*` 与 `scripts/archive-scale-v2.mjs`）中予以修复：

## 1. `unscoped-evidence-v1`（R1 初版评测）勘误

1. **基线身份混同（E01）**：旧报告中的 `B_v066` 实际启动了包含 R1 代码的同一工作区 `memex-mcp`（仅关闭 `--evidence-verify`），并非未修改的 `v0.66.0` tag（`3bbd1c3ad9`）独立环境，且复用了同一临时存储目录。v0.67 起强制从显式 `baseline-manifest.json` 分别启动经 Git commit/tree 与 `runtime_sha256` 校验的 `B66`、`M66`、`C67_off`、`C67_on` 并各自构建独立 Store。
2. **分 split 分位数覆盖缺陷（E02）**：旧脚本在三轮运行中仅保留首轮（`round 0`）的逐项延迟字典，末尾按 `dev` / `holdout` 切片时用 `round 0` 单轮分位数覆盖了先前计算的全集三轮中位数。v0.67 已改为保存全部轮次逐项样本（`raw-samples.jsonl`），按 `(round, split, arm)` 先求分位数，再取跨轮中位数。
3. **混合错证评分过宽（E03）**：旧 `score_split` 以 `bool(set(acceptedIds) & set(relevant_ids))` 判定精确支持，若同时接受一条正确记录与一条无关/错误记录（`[gold, wrong]`）会被误判通过。v0.67 `score_acceptance` 已严格区分 `at_least_one_correct`、`all_accepted_valid` 与 `exact_support`，任何混入非允许集合记录的接受均计入 `extra_wrong_acceptance_count` 并判 `exact_support = false`。
4. **已曝光留出集状态与退化区间说明（E05 / E10）**：旧 600 项数据集及其 3 例同族错配（`HOLDOUT-433 / 473 / 553`）现已公开并用于缺陷分析，在 v0.67 及后续版本中**仅作为已曝光固定回归集（Exposed Regression）**，不再标称为独立首次留出。全零错误下的 `[0.00%, 0.00%]` 聚类 Bootstrap 显式标注 `cluster_bootstrap_degenerate = true`，单侧二项上界显式标注基于独立同分布（i.i.d.）参考假设，不构成总体零误报或跨家族相关性保证。

## 2. `archive-scale-v1`（R5 初版规模测试）勘误

1. **Smoke 文档与 JSON 数字漂移（E09）**：`docs/research/archive-scale-v1/RESULTS.md` 第 5 节正文误写了更早一次试跑数字（`500,971` 可见 tokens、`1,124` 条记录、`596` 条冷记录），而同次提交的 `smoke-500k-validation.json` 实际记录为 `501,001` 可见 tokens、`811` 条记录、`409` 条冷记录；增量写入实跑为 30 次新增，与协议草案“50 次新增/更新”不一致；回执内 `commit` 字段写为 `v0.66.0` 字符串但实际加载了含 R1 的工作树。
2. **冷重开、峰值内存与复杂度表述边界（E08 / E10）**：
   - 旧脚本的 `coldReopenMs` 实为同一 Node 进程内关闭并重开 SQLite 句柄（`warm_process` / `restarted_process_warm_fs`），并非清空操作系统页缓存后的真实冷启动（`os_cold_controlled`）。
   - 旧 `peakRssMib` 实为脚本结束时单次读取 `process.memoryUsage().rss`，并非运行期真实高水位（`VmHWM`）。
   - 仅凭 `500K` 与 `10M` 两个合成规模点不足以归纳 `O(log N)` 渐近复杂度结论；上述旧结果统一标记为“待按 v0.67 修正协议复核的历史初测回执”。
