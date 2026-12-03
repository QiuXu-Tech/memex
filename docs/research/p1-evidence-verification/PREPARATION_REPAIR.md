# S2 准备失败的修复与验证

**历史修复记录。** 下文描述 S3 批准前的实现与验证。随后实际 S3 已完成原生准备，并在 A 续跑达到累计输入边界后停止；当前 152 事件账本保留原 96 事件字节前缀。最新事实见 [S3 执行报告](artifacts/native-supplement-03/execution-report.md)。

更新：2026-11-29，Asia/Shanghai。本文描述后续代码修复；原 S2 结果、冻结工件及 96 事件的执行账本保持原样。修复不是一次新的模型实验，也不把 S2 改记为成功。

## 实际原因

S2 在 `w-101/r1` 的准备阶段完成 14 个 DeepSeek 请求，随后一个请求在发送前被 `phase_reference_input_budget_exhausted` 拒绝。累计 reference input 为 259,536，阶段上限 262,144；provider input 为 233,771、output 为 1,446。没有形成可用 checkpoint，没有派发 A/B/C/D。

保留的工具轨迹进一步显示：唯一一次 `write_file` 用手算的字节区间 `7660..7780` 修改 `blueprints.py`，截断了相邻的 `template_folder` 参数。此后连续八次读取逐步缩小为 300、500、420、200、60、20、10、6 字节，用于定位损坏。每次往返又把已有历史送入请求，累计输入预算持续增长。这里能证明错位编辑和随后定位过程；不能由此推定更换工具后模型必然成功。原始阶段数据见 [S2 执行报告](artifacts/native-supplement-02/execution-report.md)及[预算轨迹](artifacts/native-supplement-02/budget-trajectory.json)。

## 新的编辑与读取协议

新协议显式标识为 `workspace_io_policy=bounded-pages-exact-text-v1`，默认不开启。S2 及此前路径保留原工具合同；P1-S3 必须显式选择新版本。

- **用唯一原文定位修改。** 修改现有文件时传入当前文件哈希、唯一的 `old_text` 与替换内容。原文找不到、出现多处、文件哈希过期或字段不符合新合同，均拒绝修改；不再让模型计算编辑字节范围。新文件要求 `expected_sha256` 和 `old_text` 都为 `null`。
- **使用有界分页。** 每次读取由工具在原 4,000 字节上限和剩余字节预算内选择页长，返回 `next_offset`。对当前文件同一哈希下已经返回的页，后续重叠请求返回旧证据编号及下一页位置，避免重复交付相同文本。调用仍然计数，没有增加读取权限或预算。
- **准备阶段提供本地计数反馈。** 工具响应附带剩余 reference input、HTTP 槽、源读取与工具预算。这些数值来自 relay 和 broker 的已有计数；不表示账单费用，也不保证下一份增长后的完整请求能被准入。

新工具没有提供任务答案、隐藏评测内容或额外文件访问能力。原测试隔离、总字节、调用、输出和现金约束继续适用。

## 为什么所有方法共同采用新版工具

固定宿主 Codex 0.153.0 的实测 schema 只在 `ThreadStartParams` 提供 `dynamicTools`；固定版本的源码检查表明 fork/resume 继承 SessionMeta 中的工具定义。因此，不能只改准备线程的 schema，再宣称后续方法仍使用旧 schema。

P1-S3 明确把新版工具作为整个开发块的共同条件：准备阶段及所有后续方法的宿主定义、broker 和指令必须一致。准备阶段的预算反馈单独标明；共同 reader 的模型、分词器和数值预算不变。这是相对 S2 的工具协议修订。由于 S2 的方法派发数为 0，不存在可被这次修订悄悄合并的既有方法结果。一手记录见 [host-schema-check.json](artifacts/remaining-completion-01/host-schema-check.json) 和 [host-lifecycle-routing.json](artifacts/native-wire-routing-01/host-lifecycle-routing.json)。

## 证据导出分类修复

旧 wrapper 在复制证据后，把 blocked scope 当成用量缺失并再次抛错，导致上层统一显示 `backend_evidence_export_failed`。原 S2 的 17 个 backend 文件实际已复制；原报告保留这个事实。

新逻辑分别记录准备状态、文件复制、provider usage/completion 核验、scope 阻断和现金状态。例如，下列状态可以同时成立：

| 维度 | 可同时成立的事实 |
| --- | --- |
| 准备 | `capture_incomplete` |
| 导出 | `completed` |
| provider usage | 已完整保留并核验 |
| scope | 因预算阻断 |
| 实付现金 | `null`，未核验 |

文件成功保存不会解除停止条件。准备失败仍停止；即便准备完成，scope blocked、控制器返回 blocked completion、usage/completion 不完整或真正的导出错误也会停止。有效的 blocked completion 可以同时拥有完整用量，因此另以 `completion_receipt_blocked` 标明停发决定；即使 scope 摘要漏掉 blocked 标志，wrapper 也不能继续。新 S3 wrapper 复用同一分类与原始字节复制机制，但严格绑定自己的 profile 和一次性 scope。

## 验证边界

回归覆盖真实临时工作区中的错位修改、唯一原文替换、重复页与 UTF-8 边界、预算反馈、fork 工具一致性，以及完整复制但 scope blocked 的保留证据。S3 的批准、账本前缀、费用、顺序、checkpoint 身份和首次失败停止另行验证。测试使用受控离线输入；它们不是模型效果、真实完整准备成功或论文结果。

最终执行命令、通过数量、环境和源码哈希集中保存在 `artifacts/preparation-repair-01/validation-summary.json`。后续真实运行方案见 [P1-S3](NATIVE_SUPPLEMENT3.md)，当前账户状态见[接入记录](ACCOUNT_READINESS_20261129.md)。

### 最终集成结果

| 检查 | 实际结果 |
| --- | --- |
| P1 Python 完整发现 | 734 项：725 通过，9 跳过，0 失败、0 错误 |
| P1 JavaScript | 123 通过，0 跳过 |
| 主工程，构建并检查 bundle 后 | 197 通过，0 跳过 |
| 固定验证环境的依赖一致性 | `pip check` 通过 |

9 项跳过均依赖此环境未提供的既有固定 Python/项目 fixture；没有将它们计为通过。最终 Python 运行前后，相关生产源码及测试文件哈希一致。各组件 RED/GREEN 验证与集成套件重叠，不应相加成更多独立测试或研究样本。
