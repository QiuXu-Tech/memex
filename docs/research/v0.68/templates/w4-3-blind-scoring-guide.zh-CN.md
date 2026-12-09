# Memex v0.68 W4-3 R0 事前登记、双盲分包、打分与解盲操作指南

- **关联协议**：`docs/research/v0.68/three-arm-protocol.zh-CN.md`（`MEMEX-V068-W4-3-PROTOCOL-v1.0`）
- **评估 Schema**：`memex-extra-context-goals-v1.0`
- **模板与工具链**：
  - R0 事前登记模板：`docs/research/v0.68/templates/r0-w4-3-preregistration.template.json`
  - 双盲打分表样例：`docs/research/v0.68/templates/w4-3-blind-scoring-worksheet.template.jsonl`
  - 冻结 / 盲包 / 解盲 CLI：`scripts/prepare-w4-3-r0-package.py`
  - 三臂盲评聚合器：`scripts/v068-three-arm-scorer.py`

## 1. 全流程四步闭环

### 第一步：填写并冻结 R0 事前登记（`freeze`）

在启动任何真实付费宿主验收集运行前，复制模板并填写已获批的 R0 台账预算授权编号与锁定候选代码 `HEAD`：

1. 复制 `docs/research/v0.68/templates/r0-w4-3-preregistration.template.json` 至工作副本（例如 `artifacts/w4-3/r0-preregistration.json`）；
2. 将 `r0BudgetAuthId` 从 `"R0-2026-W43-PENDING-AUTH"` 替换为正式非 `PENDING` 授权编号（如 `"R0-2026-W43-001"`）；
3. 将 `candidateGitCommit` 填写为洁净工作树下的 40 位十六进制 Git Commit SHA，确认 `hostEnvironment.hostVersion` 与预登记项目单元清单 `registeredUnits`（满足 `MR-08`：评估目标三时 `allowedStatisticalUnits` 仅允许 `["project", "project_family"]`，禁止以单会话或单任务 `task` 充当协同统计单位）；
4. 执行 `freeze` 规范化输出冻结阈值文件并锁定权威 SHA-256：

```bash
python3 -W error scripts/prepare-w4-3-r0-package.py freeze \
  --input artifacts/w4-3/r0-preregistration.json \
  --out docs/research/v0.68/frozen-thresholds.json \
  --out-sha256 docs/research/v0.68/frozen-thresholds.json.sha256
```

### 第二步：隔离运行三臂宿主并生成双盲评审包（`blind`）

所有预登记项目单元在完全隔离的 `worktreePath` 与 `memexRoot`（A 臂不挂载 `memexRoot`；B 臂仅 `l2`；C 臂开启 `l2,l3`）中执行完毕后，汇总机器侧自动采集元数据 `raw-host-runs.jsonl`（含执行状态 `status`、`contextMechanisms`、`componentPerformance` 以及汇总该项目全部参与对话的 `aggregateProjectCost`），运行 `blind` 生成密封映射密钥与去身份空白打分表：

```bash
FROZEN_SHA="$(awk '{print $1}' docs/research/v0.68/frozen-thresholds.json.sha256)"

python3 -W error scripts/prepare-w4-3-r0-package.py blind \
  --frozen-thresholds docs/research/v0.68/frozen-thresholds.json \
  --expected-thresholds-sha256 "$FROZEN_SHA" \
  --raw-runs-jsonl artifacts/w4-3/raw-host-runs.jsonl \
  --reviewers reviewer_01,reviewer_02 \
  --out-sealed-key artifacts/w4-3/blind-key-SEALED.json \
  --out-worksheet artifacts/w4-3/blind-worksheet.jsonl
```

- `blind-key-SEALED.json`（权限 `0600`）由实验协调员密封保管，内置加密随机盐（`secrets`）与 `mappingCommitmentSha256` 承诺哈希，在全部评审员提交打分表前**严禁向评审员公开**。
- `blind-worksheet.jsonl` 已物理剥离一切 `arm`、`memexRoot`、`levels`、`contextTools`、`worktreePath`、`contextMechanisms` 与 `componentPerformance` 字段，并经乱序洗牌与防泄漏扫描校验。

### 第三步：独立双盲评审与分歧仲裁

至少 **2 名独立评审员**针对分发的匿名交付快照与 `blind-worksheet.jsonl` 逐行核验并填写（字段格式参考 `docs/research/v0.68/templates/w4-3-blind-scoring-worksheet.template.jsonl`）：

| 字段名 | 类型与取值范围 | 打分与核验规则 |
| :--- | :--- | :--- |
| `unifiedQualityGatePassed` | `bool` | 在该盲包交付快照上实跑预登记的 `unifiedQualityGateCommand` 是否全量通过 |
| `taskSuccess` | `float [0, 1]` | 交付物达成项目功能与约束验收比例；**若 `unifiedQualityGatePassed` 为 `false`，必须填 `0.0`** |
| `compactionContinuityScore` | `float [0, 1]` | 目标一：跨多次上下文压缩后的需求、架构决定与工具证据连续性得分 |
| `activeConstraintRetentionRate` | `float [0, 1]` | 目标一：所有未显式撤销硬约束在压缩后继续被遵守的比例 |
| `buildGroundingScore` | `float [0, 1]` | 目标二：跨模块修改与断言同当前代码、工作树状态及真实工具回执一致的得分 |
| `hallucinationRate` | `float [0, 1]` | 目标二：虚构接口/配置、引用过期回执、将未验证假设当事实或未跑测试即宣称完成的比例 |
| `projectCollaborationEfficiencyScore` | `float [0, 1]` | 目标三：同项目多会话接口衔接、冲突闭合与阻塞交接协同效率得分 |
| `duplicateWorkRate` | `float [0, 1]` | 目标三：跨会话重复调研、重复实现、契约分叉返工占总构建工作量的比例 |
| `failures` | `list[object]` | 仅允许填写 19 项注册失败码（`{"goal": "...", "code": "...", "count": >=1}`） |
| `evidenceNotes` | `string`（必填） | 具体测试输出、代码提交或会话交接证据摘录（禁止猜测实验臂身份） |

**仲裁规则**：当同一 `blindPacketId` 的两名主评审员在 `unifiedQualityGatePassed` 出现布尔分歧，或任一数值指标极差超过 `maxScoreSpreadBeforeAdjudication`（默认 `0.20`）时，必须由独立于主评审员的**第三名仲裁评审员**在同一打分表中追加一行 `"isAdjudication": true` 的裁决记录；否则 `unblind` 将按 Fail-Closed 直接拒绝解盲。

### 第四步：完整性校验解盲（`unblind`）与三臂门禁聚合

收集完所有评审员与仲裁记录后合并至 `scored-worksheet.jsonl`，运行 `unblind` 与 `v068-three-arm-scorer.py`：

```bash
python3 -W error scripts/prepare-w4-3-r0-package.py unblind \
  --sealed-key artifacts/w4-3/blind-key-SEALED.json \
  --scored-worksheet artifacts/w4-3/scored-worksheet.jsonl \
  --frozen-thresholds docs/research/v0.68/frozen-thresholds.json \
  --out-runs-jsonl artifacts/w4-3/acceptance-runs.jsonl \
  --out-audit-json docs/research/v0.68/w4-3-unblind-audit.json

python3 -W error scripts/v068-three-arm-scorer.py \
  --runs-jsonl artifacts/w4-3/acceptance-runs.jsonl \
  --tier frozen_three_arm_acceptance \
  --frozen-thresholds docs/research/v0.68/frozen-thresholds.json \
  --expected-thresholds-sha256 "$FROZEN_SHA" \
  --evaluated-goals G1,G2,G3 \
  --claim-improvement \
  --out-json docs/research/v0.68/three-arm-acceptance-receipt.json \
  --out-md docs/research/v0.68/three-arm-acceptance-receipt.md
```

## 2. 提交前强制核验清单（Checklist）

- [ ] **R0 授权非占位**：`frozen-thresholds.json` 中 `r0BudgetAuthId` 不含 `PENDING`，且 `candidateGitCommit` 与实跑候选代码 `HEAD` 完全一致。
- [ ] **MR-08 项目级统计单位与合计成本**：评估目标三时 `statisticalUnit` 严格为 `project` 或 `project_family`；每个 `(unitId, arm)` 的 `aggregateCost` 汇总全部参与对话成本（`costScope = "all_participating_conversations"`），严禁仅挑最快单会话计账。
- [ ] **统一质量门槛**：所有实验臂在相同 `unifiedQualityGateCommand` 下核验（`qualityFloorVerified = true`）；未通过统一验收或超时/失败样本的 `taskSuccess` 均为 `0.0`。
- [ ] **100% 样本分母守恒**：失败、超时、未完成或不当拒答单元 100% 保留在 `acceptance-runs.jsonl` 中（`completedN + failedOrTimedOutN == registeredN`），零样本剔除。
- [ ] **零盲态泄漏与承诺一致**：`blind-worksheet.jsonl` 无任何实验臂标识痕迹；`w4-3-unblind-audit.json` 中 `mappingCommitmentSha256` 与 `frozenThresholdsSha256` 校验通过。
