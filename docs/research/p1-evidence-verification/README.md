# P1：原生上下文压缩后的证据核验

更新：**2026-11-29，Asia/Taipei**。研究分支：`research/p1-evidence-verification`。基于 Memex `49e772bbf60532682771874b7ec96958f4a179e3`。

用户已明确授权公开；[研究分支](https://github.com/QiuXu-Tech/memex/tree/research/p1-evidence-verification)和[草稿 PR #9](https://github.com/QiuXu-Tech/memex/pull/9)已建立。

用户已对第 1 批统一审批单回复“全部批准”。[BATCH1.md](BATCH1.md)记录 2 次原生尝试、16 个开发方法单元和合计人民币 100 元新增支出上限；既有公开与执行授权保留，新增具名尝试另按具体方案处理。

## 当前交付

英文题目：**When to Reopen the Source: Evidence Verification after Native Agent Compaction**。

当前交付是一份可审阅的英文方法与实验协议工作稿，以及可运行、可检查失败的研究原型。**尚无新的正式对照实验结果，也尚未投稿。** 文稿的结果占位符不代表零分或实验失败。

本轮完成事项、实际发现及剩余关卡见 [COMPLETION.md](COMPLETION.md)。

**最新 P1-S3 已批准、激活并结束。** w-101/r1 原生准备完成 13 次供应商请求、真实 compaction 和封存，取得一个控制器确认的可变工作流 checkpoint；准备阶段选定公开测试 60 项通过。A 随后完成 4 次请求，第 5 份请求在发送前因累计 reference-input 预算不足被拒绝，协议未完成、未评分；C/D 按首败规则未派发，B 仍未准入。原方法单元已消费 1 个、剩余 15 个。累计现金预留上界 ¥27.00，剩余准入容量 ¥73.00，实际费用仍为 null。正式已验收任务与正式方法结果仍为 0。[S3 执行报告](artifacts/native-supplement-03/execution-report.md) · [机器汇总](artifacts/native-supplement-03/execution-summary.json)

早期 [授权批次记录](artifacts/authorized-batch1/README.md) 和原生 Node／只读链路的开发结果保留为历史证据。它们不提供本次真实 Python 方法比较的结果。已消耗的 P1-S2 scope 不得重跑，首个失败后停止的其余 block 不得自动恢复。

[读取与编辑修复](PREPARATION_REPAIR.md)已在本次真实准备中使用；[S3 原方案](NATIVE_SUPPLEMENT3.md)保留批准前字节，当前状态见执行报告。账户与固定基线见[接入记录](ACCOUNT_READINESS_20261129.md)。两版 PDF 和匿名源码 ZIP 已同步本次开发观察；完整研究与投稿仍未完成。

| 内容 | 入口 | 状态 |
|---|---|---|
| 英文工作稿 | [PDF](manuscript.pdf)、[Markdown](manuscript.md)、[LaTeX](manuscript.tex)、[参考文献](references.bib) | 扩展方法与协议稿；16 条参考记录；56 个 `PENDING` 结果占位符；页数以 BUILD 为准 |
| 实验与统计协议 | [PROTOCOL.md](PROTOCOL.md) | 公开输入、独立任务、失败分母、H1/H2、成本口径与冻结条件 |
| 强基线 | [BASELINE.md](BASELINE.md) | 固定官方 Raw-RAG commit；实际供应商检索调用仍待凭据 |
| 执行与审查证据 | [EXECUTION.md](EXECUTION.md)、[REVIEW.md](REVIEW.md) | 记录完成事项、修复、失败和未解决边界 |
| 原生宿主开发验证 | [运行说明](artifacts/native-smoke/README.md)、[最终摘要](artifacts/native-smoke/native-smoke-02-resumed-final/summary.json) | 真实原生压缩与续跑完成；一个合成开发工作流 |
| 真实日志离线回放 | [回放说明](artifacts/replay/native-smoke-02/REPORT.md) | 原生工具事件接入研究核验器；不是在线方法臂的性能实验 |
| 实时状态与新原生接入 | [LIVE_STATE.md](LIVE_STATE.md)、[LIVE_HOST.md](LIVE_HOST.md) | 本地实际执行/L2/失鲜拒绝链路通过；早期审批阻断保留；本批协议处理与实际试跑另行记录 |
| 只读原生完整组件检查 | [实际运行记录](artifacts/readonly-native/README.md) | 5 次生成、1 次原生压缩、同父线程 3 个 fork；A/C/D 都正确，C/D 输入 tokens 相同；不是正式效果实验 |
| 原生单次审批与批次额度 | [APPROVALS.md](APPROVALS.md)、[BATCH1.md](BATCH1.md) | 已核对安装版协议；绑定真实 pending 调用，依据已给出的会话授权单次回应；不声称新的人类在场或持久授权 |
| 两来源开发准备 | [PAIRED_RUNNER.md](PAIRED_RUNNER.md) | 16 个单元的公开输入与计划已绑定；未执行完整方法比较，不作为正式结果 |
| 执行、成本与评分绑定 | [EXPERIMENT.md](EXPERIMENT.md) | 冻结、首次调度、完整组件封口、具体执行绑定、独立评分合并；37 项契约测试 |
| 真实来源与环境复现 | [候选采集](tasks/acquisition/README.md)、[初次复现](tasks/reproduction/README.md)、[扩展资格检查](tasks/reproduction-expansion/README.md) | 全部 16 候选已检查；12 个来源资格通过，4 个有明确限制；0 个验收冻结的 P1 任务 |
| 任务与人工审阅材料 | [TASKPACKS.md](TASKPACKS.md)、[ANNOTATION.md](ANNOTATION.md) | 11 个待验收包，22 份空白双审材料，0 人工标注/裁决 |
| 投稿准备与官方格式 | [SUBMISSION.md](SUBMISSION.md)、[SUBMISSION_PACKAGE.md](SUBMISSION_PACKAGE.md)、[投稿准备说明](CONTRIBUTIONS.md) | 官方 TMLR review 样式、源文件包及真实 AI 使用说明；作者资料、ORCID 与指定 OpenReview ID 已齐；基线接入与最终稿件审阅待完成，尚未提交 |
| 排版与重建 | [BUILD.md](BUILD.md) | 可编辑源文件、构建命令与逐页 PDF 检查记录 |

## 论文要回答的问题

在原生上下文压缩后，面对代码版本改变、测试尚未执行、结果被后续事件取代等情况，显式核验能否比强原始历史检索提高后续决策质量？如果可以，按需核验能否在保持质量的条件下降低**全流水线**成本？

“摘要不足时回看原文”本身已有直接先例；TierMem 已有摘要到原始日志的选择性升级，Raw-RAG 已展示强原始历史检索的重要性。本文必须检验的是当前证据资格与执行语义的增量价值，不能仅凭新增架构命名宣称创新。相关原始文献及实现边界见工作稿第 2 节和附录 D。

## 已实现的研究组件

代码位于 [`scripts/paper1/`](../../../scripts/paper1/)。

- `claims.mjs`：对可观察请求、草稿、上下文和工具说明建立自动抽取输入边界；拒绝金标准、预置 claims、正确来源位置等字段。当前没有自然任务上的模型抽取准确率结果。
- `archive.mjs`：使用真实 Memex L2 保存和分页打开原始事件；动态来源定位；全 session catalog 水位和可信 head 内容承诺；重启使旧缓存失效。
- `verification.mjs`：测试结果、当前版本、历史操作授权三类核验；显式处理版本、实际执行、时间、生效、撤销、冲突、不完整视图、缓存来源篡改和异步竞态。历史授权检查不授予执行权限。
- `normalize-node.mjs`：受支持 Node/TAP 命令的窄解析器，检查完成事件、退出码、非零实际测试数和 host 提供的执行前后版本摘要。无法解析相关事件时不能把视图声明为完整。
- `rawrag_adapter.py`：调用固定官方 Raw-RAG 的 `add/search`，保留原始公开来源；官方完整展示与固定预算适配分别命名。默认预检不调用模型。
- `analyze.py`：以冻结计划左连接运行记录，保留缺失和失败分母；先在任务内聚合重复运行，再进行项目与任务分层 bootstrap；质量和成本损坏分别处理。
- `native_smoke.py`：有界的原生宿主预检与开发验证，保留实际命令结果、原生压缩事件及失败尝试。
- `live-state.mjs`、`live-broker.mjs`：每次决策重读指定文件/环境，绑定实际执行前后状态；真实 L2 接入、缓存失效、有界公开工具与新会话限制。
- `native_live.py`、`live_mcp.py`：当前工作区原生接入控制器和三工具公开界面；真实运行的阻断与独立抽取结果见 [记录](artifacts/live-native/README.md)。
- `approvals.py`：支持真实安装版的一次性 MCP elicitation / user-input 协议；可记录已有会话授权的来源，或使用真实终端输入。未知/重复/显式设备验证请求拒绝，不持久化权限。
- `batch_limits.py`、`native_permit.py`：唯一中央台账与固定运行源、模型、输出和期限的一次性许可；不把完整费用未知值写成零，不证明真人身份。
- `paired_runner.py`：固定两来源和 16 个开发单元的输入准备及准入报告；执行后端尚未齐备时明确返回错误，不伪造完成记录。
- `python_workflow.py`、`python_workflow_child.py`：两份固定公开 Python 来源的实际测试、pytest 阶段观察、模块来源、双流、退出码与前后状态采集；开发模式不宣称 OS 强隔离。
- `native_readonly.py`、`readonly_replay.mjs`：已有真实收据上的模型抽取、L2 核验、原生压缩与共同父线程继续回答；明确不执行实时工作区动作。
- `native_usage.py`：核对逐线程累计值和增量、去除重复通知、保留缺失和不可计量的压缩；不虚构账单或完整成本。
- `reproduce_sources.py`：固定来源、依赖和隔离边界的有界程序资格检查，记录初次失败和后续环境诊断。
- `taskpack.py`、`annotation.py`：固定 base 公开导出、隐藏字段检查、来源/材料摘要、双审与裁决结构验证；不伪造真人工作或任务验收。
- `experiment.py`：`freeze → dispatch → score-inputs → join`；完整费用未知时保留 null，评分必须绑定具体封存执行，首次失败不能被重跑覆盖。

这些组件是研究代码，历史 `scripts/evidence-check-gate.mjs` 及旧实验驱动保持原样。旧驱动和新协议不能混用后合并为同一研究结果。

## 本地验证

环境：Node 24+、Python 3.12+；统计测试需要 NumPy。先按仓库说明配置依赖并运行 workspace 链接：

```bash
python3 -m venv /tmp/p1-analysis-env
. /tmp/p1-analysis-env/bin/activate
python3 -m pip install -r scripts/paper1/requirements-analysis.txt
sh scripts/link-workspace.sh
npm run test:paper1
npm test
```

`test:paper1` 包含新的研究回归测试；原有 `npm test` 不会自动包含它们。测试数量和实际退出码以 [EXECUTION.md](EXECUTION.md) 及随附日志为准。单元测试、开发用例、模型轮次、claims 和压缩次数均不增加正式研究的独立任务数。

本次授权批次完整研究套件为 **366 项通过（70 项 Node、296 项 Python）**，零失败/跳过。历史第三批为 265 项，第二批为 184 项。各批次执行记录见 [EXECUTION.md](EXECUTION.md)。原仓库测试另为 193 项实际通过、4 项跳过；不能把跳过计成执行通过。

原生宿主默认只进行能力发现：

```bash
python3 scripts/paper1/native_smoke.py --output /tmp/p1-host-preflight
```

在具有已授权 Codex 登录的机器上，显式 `--run --model <model/list返回的模型>` 才会产生模型轮次；每次输出目录必须是新目录。当前保存的 Mac 运行使用 `gpt-5.6-sol`、Codex 0.153.0。早期 smoke、后来只读 A/C/D 组件检查与正式配对实验分别记录，不能合并成一个已完成的正式研究。

## 尚未具备的实证条件

1. **忠实 Raw-RAG 的实际服务调用。** 官方 checkout 和适配器已准备；运行环境尚无 embedding 与 reranker 的供应商凭据。预检只报告是否存在，不展示密钥。当前未产生这两类模型请求或可报告的基线质量分数。
2. **端到端真实任务链路。** 当前 Node 目标的实时状态绑定和执行 broker 已实现，真实安装版审批协议与本批已有授权已接入。新的原生试跑仍需实际模型服务完成工具调用与后续链路；只读组件检查不能替代该步骤。一般自然语言生命周期归一化和自然任务抽取准确率仍待建立。
3. **独立数据与测量。** 已有 16 个来源候选、8 个项目、12 个来源资格通过及 11 个材料包；[v2 开发预审](ANNOTATION_V2.md)和有限参考 oracle 仍不构成正式 gold 或方法结果。需把独立标签及行为检查绑定到真实封存方法制品，补齐覆盖与误差依据，再冻结正式测量。22 份旧人工表不是开发运行前提。
4. **可比性及预算冻结。** 当前 Raw-RAG 的 5,000-token 展示适配和 verifier 的每 claim 默认预算不构成已冻结的跨臂总预算。近邻 TierMem/sufficiency 对照新增后，调用量、总成本与运行计划必须重新冻结。
5. **正式结果和投稿资格。** 官方模板已排版；pilot、基于实测的功效设计、正式配对实验和外部验证尚未执行。作者资料、ORCID 与指定 OpenReview ID 已齐；基线接入与最终稿件审阅待完成，尚不具备投递条件。不能用工程检查或单个开发检查填写正式结果表。

当前外部依赖包括适用的模型服务、固定 embedding/reranker 服务，以及最终稿件的实质审阅与批准。原有授权按已记录范围保留，S3 新尝试尚未批准；账户配置与科学证据仍需补齐。密钥不应进入聊天、Git 或日志。接入后仍须完成真实任务和方法验收、共享预算冻结与成对 pilot，才进入正式实验。
