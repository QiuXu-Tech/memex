# P1-S3：修复后单个开发块

**状态：待批准，未激活，未运行。** 这是新的单次开发方案，不是对已停止 S2 的恢复。原 S2 已触发首次失败停止；尚未消费的三个 S2 native 名额不因此自动恢复使用。候选文件保留 `approval=null`、`execution_authorized=false`；本轮没有创建 S3 用户批准记录。

## 这次要解决的问题

验证新的唯一原文编辑与有界分页，能否让一个真实准备过程完整走过 `capture_parent → prime_D → compact_parent → seal`。若成功，在同一个 backend/helper 生命周期里使用同一个 checkpoint 运行原授权且未消费的 A、C、D；随后停止。本块仍是开发观察，不能当作正式四臂比较或论文主结果。

具体修复及宿主继承约束见 [PREPARATION_REPAIR.md](PREPARATION_REPAIR.md)。

## 固定执行范围

| 项目 | P1-S3 |
| --- | --- |
| 任务与重复 | 仅 `w-101 / replicate 1` |
| 新 native 尝试 | 1 个，以 `p1-native-s3-` 开头的新身份；不可重放 |
| 准备模型 | `deepseek-flash`，固定宿主、无 SDK/stream 自动重试 |
| 工具协议 | `bounded-pages-exact-text-v1`，准备和所有后续方法共同使用 |
| 后续顺序 | 准备 seal 成功并获控制器确认后，A → C → D |
| B | 固定模型与配置保留；依赖未准入，因此不派发、不预留、不评分 |
| 单块分母 | 保留 A/B/C/D 四个计划单元；本次最多执行其中三个 |
| 其余块 | 不自动继续 `w-101/r2` 或 `w-102` |
| 结果用途 | 工程完整性与开发记录；不接受任务、不冻结正式研究、不形成质量结论 |

共同 reader 的模型配置和原 16 个方法单元授权不增加；只有这一新 native 尝试需要新的具名批准。新工具定义随真实线程 fork 继承，因此该共同协议变化必须封存到 S3 checkpoint 和实现证据中，不能描述为方法工具完全未变。

## 每阶段数值边界

沿用 S2 的数值上限，修改编辑与读取协议，不扩大准备额度。

| 阶段 | HTTP | generation / compaction | reference input 累计 | 已知 provider input 阈值 | output 阈值 | 公共操作计数 | 时间 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| prelude | 16 | 16 / 0 | 262,144 | 262,144 | 8,192 | 54 | 900 秒 |
| extraction | 2 | 2 / 0 | 65,536 | 65,536 | 4,096 | 8 | 120 秒 |
| compaction | 2 | 0 / 2 | 65,536 | 65,536 | 4,096 | 2 | 150 秒 |
| seal | 0 | 0 / 0 | 0 | 0 | 0 | 0 | 30 秒 |
| 总额 | 20 | 18 / 2 | 393,216 | 393,216 | 16,384 | 64 | 1,200 秒 |

另保留最多 6 次测试执行。**公共操作计数包含 provider HTTP**；不能把表中 64 当作 64 个文件/测试工具再外加 20 个请求。在完整使用各阶段 HTTP 上限时，prelude 最多另有 38 次非 provider 公共操作，extraction 另有 6 次。

reference input 是本地完整请求的参考计数，不等于实际账单 tokens。provider input/output 列是已知累计用量的准入阈值；最后一个在途响应可能越过阈值，或返回未知用量。发生这种情况必须阻断下一请求，费用证明另为最后一次请求保留缓冲，不能声称实际总用量永远硬小于表中数值。

这些上限是明确的停止边界，**不构成模型可以在上限内完成的证明**。修复后的真实 extraction/compaction 路径仍需这一次开发运行来观察。

## 现金上限与原账本

本轮只读核验原 canonical journal：96 事件，head 为 `2e87efa67a511583a577215d4c2bcf5acc70bbb307d1916814ca541a6e2fc25f`；读取前后文件哈希一致。已持有承诺上界为 ¥19.80，已核验实付仍为 `null`。公开仓库内的 50 事件旧快照是历史证据，不能替代这份真实执行账本。

| 项目 | 保守承诺上界 |
| --- | ---: |
| 已有历史承诺 | ¥19.80 |
| 新 native scope | ¥4.00 |
| A/C/D 三个原方法单元 | 各 ¥3.20，共 ¥9.60 |
| 本块新增最多 | **¥13.60** |
| 若全部发生预留，累计最多 | **¥33.40** |
| 原总现金上限 | **¥100.00** |
| 上述最大预留后剩余准入容量 | ¥66.60 |

上述是预留与准入容量，**不是实际花费或账户余额**。不释放旧 unknown 费用，不新建一份可花费账本，也不重批原 16 个方法单元。

按本次核查的 DeepSeek 人民币高峰公开价，将全部输入保守按未缓存的 ¥2/百万 tokens、输出按 ¥8/百万 tokens 计：native 已知用量部分最多 ¥0.917504，加上 ¥3 最后请求缓冲为 ¥3.917504，向上取分 ¥3.92，仍在 ¥4 内。方法原阈值对应 ¥0.196608 加 ¥3 缓冲，向上取分 ¥3.20。公开文档的 1M context 采用 1,048,576 tokens 保守解释，加 8,192 输出所得最后请求上界为 ¥2.162688，小于 ¥3 缓冲。[价格依据](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)

证明依赖串行请求、不可变 completion、未知/超限/迟到响应后立即停发、关闭服务端工具，以及执行当日重新核价。缓存折扣、免费额度或非高峰价格不用于降低预留；公开价也不替代最终账单。

## 准入与停止

独立的 S3 批准记录必须来自真实用户消息，并绑定候选方案、实现文件、profile、任务、原账本锚点及费用证据。哈希只证明文件身份，不能替代真实聊天授权。当前候选不含批准，默认检查和误触 `run` 均不得发请求或创建预留。

以下任一情况阻断或停止本次：

1. 批准缺失、输入哈希变化、旧 scope 重用、已消费 scope、账本锚点或现金容量不符。
2. 准备任一阶段失败，或没有真实 seal 和控制器确认。
3. usage/completion 不完整、scope blocked、隔离或版本检查不符、实际导出失败。
4. A/C/D 中某一臂的协议执行未完成；后续臂不再派发。任务测试未通过但协议完整的结果仍如实保留，不以好坏结果决定是否继续。
5. 这一块结束。无自动重试，无自动补 B，无自动扩批。

关闭 backend/helper 后，不能用 JSON 重造 epoch 再追加 B。若以后需要真正四臂开发或正式实验，应在所有依赖准备好时重新冻结相应计划，保留这次开发分母与失败，不追补成一组从未真实发生的配对。

## 审阅材料

- [修复说明](PREPARATION_REPAIR.md)
- [账户与固定基线状态](ACCOUNT_READINESS_20261129.md)
- [未批准的具名候选](artifacts/authorized-batch1/native-preparation-supplement3.json)：绑定真实 96 事件账本前缀，`approval=null`。
- [执行代码绑定](artifacts/native-supplement-03/implementation-manifest.json)、[费用证明](artifacts/preparation-repair-01/s3-cash-proof.json)及[离线集成验证](artifacts/preparation-repair-01/validation-summary.json)。
- `scripts/paper1/run_native_supplement3.py`：单块入口，默认只读，批准与激活分离。
- 实际机器上的 S3 scope 配置仅包含一个新 native 和原 A/C/D 三个方法身份；私有设置与路径不进入公开包。候选生成的只读核验另存于 `artifacts/native-supplement-03/candidate-readonly-check.json`。

本方案不包含投稿、公开预印本、合并主分支或向供应商发送邮件。
