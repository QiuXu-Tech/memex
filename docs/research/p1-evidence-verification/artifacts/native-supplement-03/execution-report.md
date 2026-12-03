# P1-S3：实际执行与停止记录

更新：2026-11-29（Asia/Taipei）。这是一次已批准、已激活、已执行并已结束的单块开发运行，不是正式效果研究。原 [S3 提案](../../NATIVE_SUPPLEMENT3.md)保留批准前字节；其中“待批准”描述的是提案形成时的状态。当前状态以本报告及[机器汇总](execution-summary.json)为准。

## 结果

**原生准备成功，产生一个真实的可变工作流 checkpoint；A 随后因累计参考输入预算不足而未完整结束。C/D 按首败规则未派发，B 仍未准入。** 四个计划方法单元全部未评分，已验收正式任务和正式方法结果仍为 0。没有自动重试、补 B、继续其他 block 或提交论文。

本次记录与早期只读组件检查分别保留，不能用“一个成功 checkpoint”宣称已经完成配对方法比较。

| 阶段或方法 | 实际完成的 provider 请求 | 观察结果 |
| --- | ---: | --- |
| 原生 prelude | 11 | 真实读取、两次唯一原文编辑、一次公开测试及一次 review |
| D 准备抽取 | 1 | 完成并保留抽取及核验记录 |
| 原生 compaction | 1 | 完成压缩、封存及控制器确认 |
| A | 4 | 第 5 份完整请求在 provider 发送前被本地拒绝；`capture_incomplete` |
| B | 0 | 固定依赖未准入；未预留、未评分 |
| C / D | 0 / 0 | 因前一方法协议未完成而未派发、未评分 |
| 本次合计 | **17** | 准备 13 + A 4；不把本地拒绝算作完成的 provider 请求 |

## 批准、部署与执行边界

本次用户原话为：

> 同意
> 你能不能一次性把这些全部弄完

[真实批准记录](user-approval.json)保留这段原话，并绑定此前具体的单块提案；没有将用户原话改写为“同意 P1-S3”。旧校验器只接受固定具名引文，因此新增了此具体回复与既有提案上下文的严格校验。原任务、scope、预算、共同模型配置、A → C → D 顺序及首次失败停止规则均未扩大。缺失或错误上下文、引用替换及扩批解释仍被拒绝。详见[批准验证](approval-validation-summary.json)。

实际机器安装了 19 个新增或变更文件，核对 78 个执行相关文件；安装前后原 canonical journal 字节一致。随后只读检查通过，向原账本追加一次激活事件，再执行完整无请求预检，得到 `dispatch_ready=true`。实际运行仅启动一次。

| 执行绑定 | SHA-256 |
| --- | --- |
| 已批准候选 | `ae024f06dfbb1cce4897fee7874e95d07e18819b0c92345b5da85623efeae7e4` |
| 真实批准记录 | `2499fe909b3a9958af032cfc524fb2770f20de1a220438a5ea1960f43b8c0a6d` |
| 75 文件实现清单 | `681d83b85bb58721c6d87f0bdffb963bab0c82eb9979ae9f7303355dd86ff68b` |
| 原提案字节 | `11263a06ce44b1c6c982cca2ba417cd121de3f3f072b6fa4bd4a061fd5edfc6d` |

执行前再次读取 [DeepSeek 官方价格页](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)，仍按未缓存高峰输入 ¥2 / 百万 tokens、输出 ¥8 / 百万 tokens 保守预留；不使用缓存折扣或免费额度降低预留。价格证据仍属于同一实际 UTC 日期。公开价不是实际账单。

## 原生准备已经完成了什么

准备过程真实完成 `capture_parent → prime_D → compact_parent → seal`。控制器确认的 checkpoint 摘要为 `b2a6e0a5108052e4cb1651d08a92319fdf07d703507bafae9ce7c63d7d308548`，sealed checkpoint 摘要为 `4e4d63ba5c0d241d7a723c5ace06deaae9f01feaf7017130284f352eab1bbc1c`。

Prelude 共发生 10 次公共 workspace 工具调用：1 次列目录、5 次读取（20,000 bytes）、2 次唯一原文编辑、1 次测试和 1 次 review。两次编辑的 replacement content 共 427 bytes；这不是最终 diff 大小。实际隔离执行 `pytest tests/test_blueprints.py` 的结果是 **60 passed、0 failed、0 errors、exit 0**。这些是准备过程的选定公开测试，不能改称 A 的质量成绩或隐藏行为 oracle 的评分。

| 用量 | Prelude | Extraction | Compaction | 准备合计 | A | 本轮合计 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Provider input tokens | 179,043 | 8,792 | 21,834 | **209,669** | **48,290** | **257,959** |
| 其中 cached input | 157,440 | 0 | 128 | **157,568** | **34,048** | **191,616** |
| Provider output tokens | 1,607 | 596 | 684 | **2,887** | **250** | **3,137** |
| 本地 reference input | 197,594 | 9,305 | 24,871 | **231,770** | **51,999** | **283,769** |

Cached input 是 provider input 的子集，不再次相加；本地 reference input 是另一种累计准入口径，也不与 provider input 相加。17 份已完成请求都有完整 usage 和 `continue` completion receipt。完整 provider 计量不等于方法协议完整，也不等于实际费用已经核销。

## A 为什么停止

A 成功完成 checkpoint 核验和同父 fork；在 continuation 中只完成 1 次列目录和 3 次 4,000-byte 读取，没有编辑、测试或 review。它随后收到 `scope_reference_input_budget_exhausted`，`willRetry=false`，turn 以 failed 结束。

| A 请求 | 当次完整请求的 reference input | 累计 | 原 65,536 上限的剩余容量 |
| --- | ---: | ---: | ---: |
| 1 | 10,012 | 10,012 | 55,524 |
| 2 | 12,373 | 22,385 | 43,151 |
| 3 | 14,041 | 36,426 | 29,110 |
| 4 | 15,573 | 51,999 | 13,537 |
| 下一请求 | 发送前本地拒绝 | 仍为 51,999 | 仍为 13,537 |

拒绝记录保存了完整接收的 64,688-byte 请求之摘要、错误码及 `provider_dispatch_started=false`，没有保存该请求的精确 reference-token 数；本报告不补造该数值。由准入代码与错误码可推断它超过剩余 13,537 reference tokens。

本地计数累加的是每一轮完整请求，包括已有上下文和工具返回，不只是新读到的源文件。请求会随历史增长；provider 缓存不抵扣这一独立的本地准入计数。A 的 4 个 HTTP 请求尚未耗尽 8 次请求上限，但下一次请求已不能通过累计输入约束。

现有 wrapper 保留顶层 `method_protocol_incomplete`，方法记录保留较粗的 `runtime_backend_or_controller_error`。精确原因来自保留的 relay rejection 和宿主 terminal error，不改写原始记录。Method relay 的 `blocked=false` 表示没有 sticky blocked 状态，不否定下一请求的预算准入拒绝。证据导出与 provider usage 完整性均为 completed / complete。

**这不是 A 测试失败、工具错误、供应商故障或已测得的方法效果。** 目前没有证据支持关闭预算校验或将停止改记为完成。后续若评估共同预算反馈、上下文开销或额度，应作为新协议设计，在所有方法之间统一处理；当前 S3 实现及结果保持不变。

## 账本、费用与证据完整性

| 项目 | 最终事实 |
| --- | --- |
| Canonical journal | 152 事件，原 96 事件字节前缀保持一致 |
| 本次新增事件 | 56：激活 1 + 实际执行 55 |
| S3 native | 1 次已消费，剩余 0；准备已完成 |
| 原方法单元 | A 已预留/执行 1 个；剩余 15 个，不自动派发 |
| 本次新增预留上界 | ¥7.20：native ¥4.00 + A ¥3.20 |
| 累计持有承诺上界 | **¥27.00** |
| 原总现金上限 / 剩余准入容量 | ¥100.00 / **¥73.00** |
| 已核验实际费用 | **null**；不是 ¥27 已付款，也不是 ¥73 账户余额 |
| 预算违例 | 未观测到 |
| 运行生命周期 | backend 与两个 relay 均已关闭；不得重造活跃 epoch 来补 B/C/D |

最终 journal SHA-256 为 `c26dc8a505fd2ae115949fff1f1bc968010222d4e0b8a578970bb7ea7449c080`，head 为 `263a86a906a6ebf850a031c936c9e3c86ddab60dc2ff1df3ae54c7fd84a2dcab`。公开仓库内早先的 50 事件账本仍是历史快照，不能替换真实机器上的 152 事件执行账本。

完整导出有 **1,504 个文件、14,842,951 bytes**，逐个大小与 SHA-256 核验通过。私有归档另在本地独立解包读取并复核全部 1,504 项，0 缺失、0 摘要不符。见[独立导出核验](export-verification.json)。原始归档包含操作路径，保留为私有研究证据，不加入匿名投稿源码 ZIP。

## 对论文与后续工作的影响

本次闭合了此前没有成功的可变工作流原生准备链路，并定位了共同 reader 的实际累计预算边界。仍未形成完整 A/C/D 比较，更没有 B 对照、确认性效应、成本优势或正式样本量依据。四臂分母、未执行状态和失败成本均保留，正文 56 个 `PENDING` 不填入推测结果。

当前可继续的准备工作包括实际证据复核、稿件及匿名包同步、账户交接和共同方法预算的离线设计。下一次真实研究运行需新的具体范围与对应准入；原 S3 单块已结束，S2 首败停止也没有解除。固定 B 还需私密接入现有 OpenAI 凭据及具备 `rerank-v3.5` 访问与适用条件的 Cohere 凭据。注册和作者标识已经收到，不再次作为待办。
