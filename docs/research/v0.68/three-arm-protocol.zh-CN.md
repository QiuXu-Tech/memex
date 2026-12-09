# Memex v0.68 W4-3 真实宿主三臂对照事前登记协议（Pre-Registered Protocol）

- **协议编号**：`MEMEX-V068-W4-3-PROTOCOL-v1.0`
- **登记日期**：`2026-12-09`
- **适用版本**：`Memex v0.68`（核心定位：模型原生上下文窗口之外的“额外上下文 Extra Context”，面向长程复杂软件构建）
- **关联外部关卡**：`W4-3`（R0 台账预算授权下的真实付费宿主 `A vs B vs C` 长程构建盲评对照）
- **配套聚合器与测试**：`scripts/v068-three-arm-scorer.py`、`scripts/test-v068-three-arm-scorer.py`
- **评估 Schema 版本**：`memex-extra-context-goals-v1.0`

## 1. 研究背景与三大用户核心目标

在大规模代码仓库的长程复杂软件构建任务中，模型原生上下文窗口（Native Context Window）面临单会话反复压缩摘要导致的信息衰减，以及同项目多会话并行推进时的跨对话状态失步。`Memex v0.68` 不替代宿主原生短期工作记忆，而是作为模型原生窗口之外的**结构化额外上下文（Extra Context）**提供会话连续性账本（`L2`）与项目共享协同层（`L3`）。

本事前登记协议严格围绕以下**三大用户核心目标**建立因果裁决链路，拒绝以检索离线召回率或合成问答分数替代真实宿主构建效果：

1. **目标一（`goal_1_compaction_continuity`）—— 减少超长复杂对话构建任务中多次压缩上下文导致的失忆**
   - 在经历多轮上下文压缩（Compaction）后，持续保留仍然生效的用户/架构约束（Rolling Constraints），阻止已被证伪或否决的失败方案死灰复燃（Rolling Rejected Attempts），维持工具执行回执与决策之间的证据链（Tool Receipt Linkage），消除压缩边界的信息黑洞与重复排查。
2. **目标二（`goal_2_build_grounding`）—— 减少长程复杂构建任务中模型的幻觉**
   - 确保模型在跨模块修改、架构迁移与测试修复时具备充分且新鲜的事实锚定：覆盖必需上下文、避免错选与误读、阻止版本与需求范围漂移、严格区分“未验证假设（Hypothesis）”与“已验证事实（Verified Fact）”、完整保留冲突双边证据而非单边截断、实时对齐 Git 工作树文件 SHA-256 与 `HEAD` 状态，杜绝未经工具实测即宣称构建完成。
3. **目标三（`goal_3_project_collaboration`）—— 项目共享层（L3）上下文帮助同项目多对话协同，提高大型长程复杂构建任务的效率**
   - 在同一大型项目的多个并发/接力会话之间，通过 `L3` 项目共享层同步接口契约、工作树变更增量、冲突消解结论与阻塞项认领状态，消除跨对话重复调研与重复编码、预防接口契约分叉与陈旧状态静默覆盖、避免阻塞交接遗漏，并严防单会话私有未证实假设外泄污染全局共享上下文。

## 2. 三臂最小对照设计（Minimal Three-Arm Controlled Design）

为将“单会话额外上下文（`L2`）”与“项目共享协同上下文（`L3`）”的净因果效应完全剥离，实验采用固定宿主、固定模型与固定预算下的**三臂配对最小对照设计**：

| 实验臂标识 | Memex 启动参数与机制配置 | 允许使用的上下文机制 | 对照角色与因果裁决职责 |
| :--- | :--- | :--- | :--- |
| `A_host_native_compaction` | 不挂载 Memex（`--root` 为空，关闭全部 Memex MCP 工具与钩子） | 宿主原生上下文压缩/摘要流程 + 正常代码库读写、终端构建与测试工具访问 | **宿主原生基线臂**：度量仅靠原生窗口与宿主压缩摘要时的失忆率、幻觉率与多会话摩擦基线 |
| `B_session_l2_extra_context` | `--levels l2 --context-tools`（独立 `--root`，**关闭 L3**） | 在 A 全部能力基础上启用 Memex `L2`：含 `PreCompact` / `checkpoint` 自动回执提取（含 `fileDigests` 与 Git `HEAD`）及 `memory_materialize` 按需物化 | **会话级额外上下文臂**：**对比 `B vs A` 裁决目标一（抗压缩失忆）与目标二（降构建幻觉）** |
| `C_session_l2_plus_project_l3` | `--levels l2,l3 --context-tools`（独立 `--root`，开启同项目跨会话共享 `L3`） | 保持 B 全部条件，额外开启项目共享层 `L3`：含 `memory_sync` 的 `delta`（增量拉取）、`publish`（契约/已验证结论发布）、`resolve`（多父分支冲突闭合）、`claim`（`handoff_blocker` 跨进程互斥认领） | **完整协同额外上下文臂**：**对比 `C vs B` 裁决目标三（多对话协同提效）**，同时检验目标一/二无退化；**对比 `C vs A` 裁决端到端整体增益** |

## 3. 硬性方法学纪律（Mandatory Methodological Disciplines）

违反以下任一条款的运行批次，在 `scripts/v068-three-arm-scorer.py` 聚合阶段必须直接抛出 `ValueError` 作废，不得进入报告：

### 3.1 独立统计单位纪律（防伪重复 Pseudo-Replication）

- **唯一合法独立统计单位（`statisticalUnit`）**：`task`、`project`、`project_family`。
- **严禁充当独立样本的伪统计单位**：`query_replay`、`compaction_checkpoint`、`conversation_turn`、`single_session_in_project`。同一独立单元内部的多次压缩或多个协同子会话必须先在单元内聚合，再按 `unitId` 做跨臂配对比较。

### 3.2 开发校准集与冻结验收集双层隔离（`evaluationTier`）

1. **`dev_task_calibration`（开发集校准层）**：用于校准任务复杂度与探针日志完整性；输出 JSON 中 `taskLevelImprovementClaimed` **必须恒为 `false`**，且暴露过的任务严禁复用于验收集。
2. **`frozen_three_arm_acceptance`（冻结验收集盲评层）**：开跑前冻结阈值配置 `frozen-thresholds.json`（锁定 SHA-256 与 R0 台账预算授权编号 `r0BudgetAuthId`）；仅当冻结阈值核验通过、样本量达到 `minRegisteredN` 且全部事前冻结门槛同时达标时，`taskLevelImprovementClaimed` 方可置为 `true`。

### 3.3 物理目录完全隔离与意向性分析分母守恒

- 每一个 `(unitId, arm)` 实例必须使用完全独立且互不嵌套的 `worktreePath` 与 `memexRoot`（A 臂 `memexRoot` 必须为 `null`），同单元内 `modelId`、`compactionTriggerTokens`、`maxConcurrentSessions`、`wallClockBudgetSec`、`tokenBudget` 完全相等。
- 所有登记单元无论中途失败（`failed`）、超时（`timeout`）、未完成（`incomplete`）或不当拒答（`improper_refusal`），必须 100% 保留在分母中：$\text{completedN} + \text{failedOrTimedOutN} \equiv \text{registeredN}$，未完成样本 `taskSuccess` 强制按 `0.0` 计入。

## 4. 精确失败码注册表（共 19 项）

- **`goal_1_compaction_continuity`（6 项）**：`dropped_active_constraint`、`revived_rejected_attempt`、`lost_tool_receipt_linkage`、`untracked_compaction_omission`、`session_bridge_visibility_gap`、`redundant_reinvestigation`
- **`goal_2_build_grounding`（8 项）**：`context_missing`、`context_misselection`、`context_misread`、`version_or_scope_drift`、`hypothesis_promoted_to_fact`、`one_sided_conflict_clipping`、`stale_against_worktree`、`unexecuted_completion_claim`
- **`goal_3_project_collaboration`（5 项）**：`duplicate_investigation_or_impl`、`interface_contract_divergence`、`silent_stale_overwrite`、`handoff_blocker_omission`、`private_hypothesis_leak_to_shared`

## 5. 标准复现命令

```bash
# 1. 运行盲评聚合器单元测试
python3 -W error scripts/test-v068-three-arm-scorer.py

# 2. 开发集校准聚合（taskLevelImprovementClaimed 恒为 false）
python3 -W error scripts/v068-three-arm-scorer.py \
  --runs-jsonl artifacts/w4-3/dev-runs.jsonl \
  --tier dev_task_calibration \
  --out-json artifacts/w4-3/dev-summary.json \
  --out-md artifacts/w4-3/dev-summary.md

# 3. 冻结验收集盲评裁决
python3 -W error scripts/v068-three-arm-scorer.py \
  --runs-jsonl artifacts/w4-3/acceptance-runs.jsonl \
  --tier frozen_three_arm_acceptance \
  --frozen-thresholds docs/research/v0.68/frozen-thresholds.json \
  --out-json artifacts/w4-3/acceptance-summary.json \
  --out-md artifacts/w4-3/acceptance-summary.md
```
