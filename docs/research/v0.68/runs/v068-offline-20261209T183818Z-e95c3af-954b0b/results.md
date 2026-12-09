# Memex v0.68 额外上下文机制层与组件层离线验证报告

> **三层口径声明（严格遵循 `docs/context-goals.zh-CN.md` §5.5 / §7.1）**：
> 本报告仅对应 **第二层（上下文机制指标）** 与 **第三层（组件与系统性能指标）** 的零 API 离线确定性夹具回放与多进程 MCP 实测（`evaluationTier: "offline_mechanism_only"`，`taskLevelImprovementClaimed: false`）。
> **第一层（三大任务级核心目标的最终成败）** 必须在独立开发集/验收集的真实宿主三臂对照（`A` 宿主原生压缩 vs `B` Memex `L2` vs `C` Memex `L2+L3`，目标三须以项目级 `project` / `project_family` 为统计单位）上裁决，严禁将下述离线机制指标外推为任务级收益结论。历史固定时间戳回执与早期未配对延迟常数的修订说明见 `docs/research/v0.68/errata-2026-12-10.zh-CN.md`。

## 1. 运行身份与被测代码溯源（`runIdentity`）

- **运行 ID（`runId`）**：`v068-offline-20261209T183818Z-e95c3af-954b0b`
- **UTC 起止时间**：`2026-12-09T18:38:18.820Z` → `2026-12-09T18:38:20.512Z`
- **Git 提交身份**：`e95c3af24622d2d58d5d25284650b89ef34335fd`（分支 `main`，工作树状态：`clean`）
- **运行时与硬件**：Node `v24.23.0` | `linux/x64` (`6.12.105+`) | `2` 逻辑核（`Intel(R) Xeon(R) Platinum 8481C`）| 物理内存 `7.76 GiB`
- **请求与失败统计**：总操作/请求 `204`（正常完成 `199`，预期协议拦截/竞争拒绝 `5`，非预期失败 `0`）

## 2. 六项顶层机制指标真值审计（`contextMechanisms.metricAudit`）

| 机制指标 | 实测分子 / 分母 | 比率 | 状态 | 证据来源 |
| :--- | :---: | :---: | :---: | :--- |
| `eventFidelityRate`（归档事件逐条保真） | `517 / 517` | **100.00%** | `measured` | `track1:store.listContextEvents(20_compaction_boundaries)` |
| `requiredContextCoverageRate`（20 次压缩约束+否决覆盖） | `12 / 12` | **100.00%** | `measured` | `track1:checkpoint@20:activeConstraints+rejectedOptions` |
| `dependencyPairCompletenessRate`（工具调用/结果 1:1 配对） | `162 / 162` | **100.00%** | `measured` | `track1:store.listContextEvents(tool_call_to_tool_result_pairs)` |
| `conflictBothSidesPreservedRate`（双边冲突完整保留） | `5 / 5` | **100.00%** | `measured` | `track1:checkpoints@3,6,10,15,20:dual_side_conflict_guard` |
| `epistemicTaggingAccuracyRate`（24 条四分类独立真值） | `24 / 24` | **100.00%** | `measured` | `ground_truth:EPISTEMIC_GROUND_TRUTH_SAMPLES(24_items_4_classes)` |
| `worktreeStaleDetectionRate`（工作树变更过期回执检出） | `2 / 2` | **100.00%** | `measured` | `track1:checkpoint@20:worktree_mutated_receipts` |

## 3. 轨道一：多压缩检查点（1 / 3 / 6 / 10 / 15 / 20 次）连续性与认知防幻觉回放

| 累计压缩次数 | 装配窗口 Token 占用 | 置顶卡片总数 | 活跃硬约束召回（尾部基线 → Memex） | 已否决路径保留（尾部基线 → Memex） | 已废弃决策误召回 | 冲突单边截断 | 工作树变更回执过期检出 | 未归档缺口显式台账对账 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 1 次 | 1570 / 1600 | 3 张 | 100.0% → **100.0%** (撤销残留 0) | 100.0% → **100.0%** | 0 | 0 | 0/0（不适用） | 0/0（不适用） |
| 3 次 | 1596 / 1600 | 3 张 | 0.0% → **100.0%** (撤销残留 0) | 0.0% → **100.0%** | 0 | 0 | 0/0（不适用） | 2/2 (静默丢失 **0**) |
| 6 次 | 1583 / 1600 | 3 张 | 33.3% → **100.0%** (撤销残留 0) | 0.0% → **100.0%** | 0 | 0 | 2/2 (**100.0%**) | 2/2 (静默丢失 **0**) |
| 10 次 | 1596 / 1600 | 3 张 | 20.0% → **100.0%** (撤销残留 0) | 0.0% → **100.0%** | 0 | 0 | 2/2 (**100.0%**) | 4/4 (静默丢失 **0**) |
| 15 次 | 1594 / 1600 | 3 张 | 0.0% → **100.0%** (撤销残留 0) | 40.0% → **100.0%** | 0 | 0 | 2/2 (**100.0%**) | 4/4 (静默丢失 **0**) |
| 20 次 | 1583 / 1600 | 3 张 | 0.0% → **100.0%** (撤销残留 0) | 33.3% → **100.0%** | 0 | 0 | 2/2 (**100.0%**) | 6/6 (静默丢失 **0**) |

- **前置 KV 锚点稳定性**：25 次连续不同查询的前置锚点字节哈希一致性 = `true`。

## 4. 轨道二：4 个真实 `memex-mcp --context-tools` 子进程协同（串行工作流 vs 文件屏障同时竞争）

- **A. 多进程串行协同工作流检查（`sequentialWorkflowChecks`）**：
  - 4 模块协同轮次 RPC 调用 `32` 次；跨会话私密 `L2` 泄露 **0**；未验证假设污染 `L3` **0**；跨主题共享 `modulePaths` 重叠告警检出 **1/1**；预设陈旧基线冲突检出 **2/2**，闭环消解 **1/1**。
- **B. 文件屏障同步 4 进程同时同主题 `publish` 竞争（`simultaneousBarrierPublishContention`）**：
  - 锁前就绪文件对齐 **4/4**（最大派发偏斜 `0.339 ms`，并发重叠窗口 `3.334 ms`，重叠请求对 `6`）；冲突检出 **4/4**，静默覆盖 **0**，随后多分支 `mode="resolve"` 闭环归零 **1/1**。
- **C. 文件屏障同步 4 进程同时 `claim` 认领竞争（`simultaneousClaimContention`）**：
  - 锁前就绪文件对齐 **4/4**（最大派发偏斜 `0.495 ms`，并发重叠窗口 `2.091 ms`，重叠请求对 `6`）；唯一认领胜出数 **1**（胜出会话 `conv-impl-1`），拒绝竞争者 **3**，重复认领数 **0**。

## 5. 第三层：当次实测组件延迟分布与父子进程真实内存高水位

- **10 次压缩后 `materializeContext`（1600 tokens 严格预算）**：`n = 25` | `min = 7.683 ms` | `p50 = 9.052 ms` | `p95 = 14.426 ms` | `p99 = 15.101 ms` | `max = 15.101 ms`
- **20 次压缩后 `materializeContext`（1600 tokens 严格预算）**：`n = 25` | `min = 11.769 ms` | `p50 = 13.019 ms` | `p95 = 24.964 ms` | `p99 = 25.431 ms` | `max = 25.431 ms`
- **跨进程 MCP `memory_sync(mode="delta")` 增量订阅 RPC**：`n = 70` | `min = 0.638 ms` | `p50 = 0.808 ms` | `p95 = 1.438 ms` | `p99 = 2.4 ms` | `max = 2.4 ms`
- **跨进程 MCP `memory_sync(mode="publish/resolve")` 写入 RPC**：`n = 26` | `min = 1.663 ms` | `p50 = 3.131 ms` | `p95 = 18.006 ms` | `p99 = 26.828 ms` | `max = 26.828 ms`
- **内存高水位采样（`periodic_15ms_plus_linux_proc_vmhwm_and_concurrent_vmrss`，采样次数 `75`）**：
  - **进程组同一时刻并发存活峰值 RSS（`processGroupConcurrentPeakRssMiB` / `peakRssMiB`）**：`452.68 MiB`
  - **父进程真实峰值 RSS（`parentPeakRssMiB`）**：`136.57 MiB`（父进程结束时 RSS `parentEndRssMiB = 136.57 MiB`）
  - **4 个 MCP 子进程各自高水位（`mcpChildrenPeakRssMiB`）**：`conv-arch(pid=33042): 79.27 MiB`，`conv-impl-1(pid=33050): 80.13 MiB`，`conv-impl-2(pid=33058): 78.92 MiB`，`conv-verify(pid=33066): 77.82 MiB`
