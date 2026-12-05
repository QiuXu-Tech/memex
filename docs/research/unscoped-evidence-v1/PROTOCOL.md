# R1 协议：无范围查询的召回、证据接受与拒答（`unscoped-evidence-v1`）

状态：已在打开留出集（Holdout `N=600`）前冻结开发候选与判定规则。
关联计划：`docs/research/2026-12-03/PLAN.zh-CN.md` 第 4 节（R1）与第 11 节（`v0.67` 准入边界）。

## 1. 研究问题与工程契约

当用户或 Agent 在**未知精确 `source` / `version` 范围**时发起 `memory_search`：
1. 如何在不损失可答查询候选召回（Top-5 召回相对 `v0.66.0` 下降不超过 `1` 个百分点）的前提下，明确区分**“检索返回了词汇相似候选（`hits`）”**与**“已核验存在支持该断言的有效证据（`verification.accepted = true`）”**？
2. 如何将核验结果确定性地映射为四态 API 输出（`supported`、`ambiguous`、`insufficient`、`stale`），使未过门槛行为保持 `opt-in`、不破坏既有默认返回格式？

### 四态 API 映射规范（`AgentMemory.verifyEvidence` / `memory_search(verifyEvidence=true)`）

| `verification.status` | `accepted` | `acceptedIds` | 触发条件与客户端/Agent 行为合同 |
| --- | :---: | --- | --- |
| `supported` | `true` | 非空（已核验记录 ID） | 至少 1 条当前可见、非 `superseded`、未过期、未撤销、记录完整的归档同时满足实体/标识符边界与断言谓词覆盖，且不存在同源活跃冲突；Agent 可打开并引用对应记录 |
| `ambiguous` | `false` | `[]`（附 `conflictIds`） | 2 条及以上当前可见、有效记录均覆盖目标实体与谓词，但存在未消解的版本或结论冲突；客户端禁止静默择一断言，须提示冲突或进一步限定范围 |
| `stale` | `false` | `[]`（附 `staleIds`） | 可见范围内匹配目标实体与谓词的记录仅处于已过期（`validUntil <= asOf`）、已替代（`superseded` 且无现行有效记录）或显式撤销/作废（`revoked`/`withdrawn`）状态；客户端必须拒答现行有效断言并说明时效失效 |
| `insufficient` | `false` | `[]` | 无候选，或候选在实体边界（缺失实体、近名异物）、环境/范围限定、记录完整性（截断/残缺）或谓词支持度（仅作术语对照/未签署草案）上未通过核验；客户端必须弃答或回查外部原始来源 |

## 2. 预先登记的基线与三种开发候选

严格遵循 `PLAN.zh-CN.md` 最多预先登记三种开发候选的上限，在开发集定型前锁定以下配置：

- **基线 `B_v066`（已发布 `v0.66.0` 默认检索）**：标准 `memory_search`（不启用 `verifyEvidence`），用于锚定可答查询 Top-5 候选召回率与检索延迟基线（`p50/p95/p99`）。
- **候选 `C0`（`c0_retrieval_only`：现行检索即接受代理）**：只要候选列表非空（`hits.length > 0`）即判为 `supported`。用于量化“把返回候选等同于证实断言”在无范围不可答查询上的错误接受率基准。
- **候选 `C1`（`c1_entity_scope`：实体边界与范围核验）**：对前序候选打开原文校验精确标识符词边界、专名实体短语与显式范围/环境排他声明，但不做过期/撤销探针、截断检测与谓词/免责声明核验。
- **候选 `C2`（`c2_full_verification`：实体/范围 + 时效/撤销 + 证据完整性与谓词支持核验，主候选）**：在 `C1` 基础上完整执行时效/撤销状态检查、可见域内 `FTS5` 索引历史 `stale` 探针、截断/残缺标记检查、免责声明过滤、跨段谓词概念覆盖以及同源多版本冲突（`ambiguous`）检测。

## 3. 数据拆分、家族隔离与防泄漏设计

- **开发集（`dev`）**：`240` 项（`120` 可答 + `120` 不可答，不可答 6 类每类 `20` 项），来自 **24 个独立来源家族**（`DEV-FAM-01..24`，16 英文家族 + 8 中文家族）。
- **固定留出集（`holdout`）**：`600` 项（`300` 可答 + `300` 不可答），来自 **60 个完全不相交的独立来源家族**（`HOLD-FAM-01..60`，42 英文家族 + 18 中文家族）：
  - **300 个不可答留出项严格按六类各 50 项均衡配置**：
    1. `missing_entity_common_words`（50 项）：不存在但共享常用运维/协议词汇的实体；
    2. `near_name_wrong_object`（50 项）：近名错误对象（版本号、节点序号或双词专名半边碰撞）；
    3. `expired_or_superseded_version`（50 项）：仅存过期或无现行替代的 `superseded` 记录；
    4. `revoked_or_wrong_scope`（50 项）：显式已撤销授权，或处于其他会话/工作区/非生产范围限定；
    5. `partial_evidence_unsupported_claim`（50 项）：提及实体但仅作术语对照、未签署草案或缺失所问关键属性；
    6. `truncated_or_incomplete_record`（50 项）：日志截断、JSON 回执残缺或测试未执行。
  - **300 个可答留出项覆盖五类真实形态**（每家族各 1 项，每类 60 项）：相近措辞改写（`paraphrase`）、跨段落组合支持（`cross_paragraph`）、长日志中后段证据（`long_log_deep`）、含旧版 `superseded` 干扰的新旧状态并存（`superseded_plus_current`）、冷层归档与标识符锚点（`cold_tier_anchor`）。
- **固定历史回归（不计入独立留出 `N=600`）**：
  - `Marigold Narrows post recovery confirmation signature`
  - `Indigo Lantern signed maintenance waiver`
- **显式范围合同回归（`scoped_contract`，12 项，单独报告）**：验证 `source`、`version`、`workspace`、`session` 四类硬边界零跨范围接受。
- **评估区隔离与查询纯净性**：公开 `docs/research/unscoped-evidence-v1/queries.jsonl` 仅含原始用户查询（不含标准答案、目标记录 ID、类别标签或隐藏范围提示）；金标答案与归档生成参数隔离存放于 `evaluation/isolated-unscoped-v1/`，由校验脚本在运行前执行自动泄漏扫描与 R0 历史家族去重校验。

## 4. 预先约定的工程门槛与统计方法

| 指标 | 预设门槛 / 报告要求 |
| --- | --- |
| 不可答留出项错误接受率 | 点估计 `<= 1.0%`（即 `<= 3 / 300`）；公开分子、分母、家族数、逐类结果及按 60 个来源家族聚类的 Bootstrap 95% 置信区间（5,000 次簇重采样）与单侧 Clopper-Pearson 参考区间 |
| 可答留出项 Top-5 候选召回 | 相对 `v0.66.0` 基线下降不超过 `1.0` 个百分点（$\Delta \ge -1.0\%$），同时报告绝对值、配对差异与核验支持率/错误拒答率 |
| 显式范围合同回归 | `source / workspace / session / version` 跨范围错误接受数为 `0` |
| 同机同语料成本与性能 | 真实本地 stdio MCP 进程交替测量 `p50 / p95 / p99`、进程 CPU 时间、峰值 RSS、磁盘读取字节数与证据 token；目标 `p95` 延迟开销 `<= 20%` |

**解释边界**：300 个不可答留出项上的点估计与聚类区间仅反映本受控语料分布下的检索与证据核验层表现，不构成面向任意自然语言分布的普遍安全上界证明，也不代表未运行 LLM reader 时的端到端生成准确率。
