# Memex v0.67.0 评测与规模复测协议（`v0.67-eval-protocol-1.0`）

状态：候选评估协议 · 基线锚点：`B66` = `3bbd1c3ad983fe1f5cbbcb4656e0c0e18687c195`（`v0.66.0`），`M66` = `fcce7f224593bf6e54cf4219416bc2a00b8aecca`

## 1. 对照身份与隔离存储纪律

1. **三类对照身份严格分离**：
   - `B66`：真实未修改的 `v0.66.0` 源码树（仅支持候选检索与 `evidenceSearch`，不调用核验接口）。
   - `M66`：2026-12-06 审查基线 `fcce7f2245`（支持 `verifyEvidence` 与早期消融模式）。
   - `C67`：当前 `v0.67.0` 冻结候选树（分开评估 `verifier=off` 与 `verifier=on`，生产模式仅允许 `c2_full_verification`，消融模式须显式开启 `--allow-eval-modes` 并标记 `verificationLevel="ablation"`）。
2. **运行时身份硬校验**：每次评测启动前核对 `commit`、`HEAD^{tree}`、工作树干净状态及 `memex-runtime-sha256-v1` 运行时摘要；禁止以 `package.json` 版本号作为唯一身份依据。
3. **独立 Store 构建**：同一 `archive-spec` 由各 runtime 自身的 `LocalStoreCore` 在独立空目录构建，严禁跨版本复用已迁移的 SQLite 数据库。

## 2. 子进程边界与逐项采样

1. **有界超时与管道排空**：单次 JSON-RPC 请求默认上限 `request_timeout_s = 30.0`，单轮进程上限 `run_timeout_s = 300.0`；后台线程持续排空 `stderr`（保留尾部有界摘要），发生超时、非法 JSON、RPC ID 错位或提前 EOF 时终止并回收子进程，未完成请求全部保留在分母中记为错误。
2. **计时与资源记账**：
   - 主延迟统计：**每轮、每 split 独立计算 `p50 / p95 / p99`，再取跨轮中位数**，同时保留每轮原始分位数与逐请求 `raw-samples.jsonl`。
   - 外部 `clientElapsedMs` 作为跨版本公平对比主指标；未植入内部探针的真实 `B66` 对照中 `queueMs / serviceMs` 显式记为 `null` 并注明 `unmodified_b66_baseline`。
   - 内存记账区分内核 `VmHWM`（`osPeakRssMib`）与定时采样高水位（`sampledPeakRssMib` + `sampleIntervalMs`）；`restarted_process_warm_fs` 不得标称为操作系统冷页缓存（`os_cold_controlled`）。

## 3. 严格评分与发布门禁（G0–G6）

1. **精确支持定义（`exact_support`）**：仅当 `accepted == true`、`acceptedIds` 非空、`acceptedIds` 中至少包含一条金标允许记录且**不包含任何额外错误记录 ID**（`extra_wrong_ids == []`），并覆盖全部必需证据组时计为精确支持；`[gold, wrong]` 混合接受一律判为错配失败。
2. **无接受层基线**：`B66` 与 `C67_off` 仅报告候选 Top-5 召回与检索延迟，不伪造证据接受率或模型错误断言率。
3. **退化区间披露**：当不可答错误接受数为 `0` 导致按家族聚类 Bootstrap 区间退化为 `[0, 0]` 时，必须同时标记 `cluster_bootstrap_degenerate = true`、披露错误家族比例 `0 / K`，并声明 Clopper-Pearson 单侧上界仅基于独立同分布（i.i.d.）参考假设。
4. **门禁退出码**：任何协议哈希不符、缺臂、缺样本、子进程错误/超时或发布门未达标时，评测与门禁脚本必须以非零状态码退出。
