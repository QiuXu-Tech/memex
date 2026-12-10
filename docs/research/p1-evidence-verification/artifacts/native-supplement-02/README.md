# P1-S2：获批准备方案、实现与实际状态

日期：2026-11-29（Asia/Shanghai）。用户已明确回复 **“同意 P1-S2”**。这次批准对应既有提案 `P1-S2-20261129`；原公开研究分支权限、16 个方法单元和累计新增现金 CNY 100 上限继续有效。

**执行后更新：S2 已激活并实际运行 w-101/r1。14 次供应商请求完成后，下一请求因准备阶段累计参考输入预算耗尽在本地被拒；未生成检查点，剩余三个 block 按首个失败停止规则保持未运行。论文仍为 NOT READY / NOT SUBMITTED。**

完整结果见 [执行与取证报告](execution-report.md)、[机器可读摘要](execution-result.json)及[预算轨迹](budget-trajectory.json)。累计现金预留为 CNY 19.80，剩余可预留 CNY 80.20；实际现金仍为 null。原始 50-event 前缀未改，终态账本为 96 events。顶层 export failure 的次级分类问题与已复制原始文件的完整性已分别取证。

以下批准说明、阶段限额及历史验证记录仍予保留；激活前的检查记录不代表当前状态。

## 批准与运行身份

- [原始用户审阅提案](../../INPUTS_AND_APPROVALS.md)保留原字节；其中“等待批准”是提案写成时的历史状态。
- [本次明确批准记录](user-approval.json)只记录 P1-S2 的批准，不含真实作者个人信息。
- [独立 S2 grant](../authorized-batch1/native-preparation-supplement2.json)绑定原授权、原 50 条事件、四个新 scope 和[最终实现清单](implementation-manifest.json)。原 S1 grant 不改。
- [历史只读激活预览](activation-preview.json)确认当时新授权能够在旧账本中生效；该文件本身为 dry-run。后续实际激活与执行的状态见新的执行报告。
- [历史绑定核对](binding-validation.json)记录入口兼容修复前的 grant、manifest 和私有运行配置摘要；后续 [venv 修复](venv-compatibility-repair.md)更新了未激活 grant 的实现绑定，实际运行使用提交 6c7735af。12 个选中方法身份保持不变，未使用 preparation 字段改变 task 或 method ID。

固定顺序为 w-101/r1、w-101/r2、w-102/r1、w-102/r2。每个 task/replicate 配对只获得一次新准备身份。首准备未完成即停止后续在线尝试；不能用另外三个身份重试首个 block。

## 已实现的边界

| 阶段 | generation | compaction | HTTP | reference input / 已知实际 input 阈值 | 输出 | 公共操作（含 HTTP） | 最长时间 |
|---|---:|---:|---:|---:|---:|---:|---:|
| prelude | 16 | 0 | 16 | 262,144 | 8,192 | 54：16 HTTP + 38 工具 | 900 秒 |
| extraction / prime | 2 | 0 | 2 | 65,536 | 4,096 | 8：2 HTTP + 6 opens | 120 秒 |
| native compaction | 0 | 2 | 2 | 65,536 | 4,096 | 2 HTTP | 150 秒 |
| seal / 确认 | 0 | 0 | 0 | 0 | 0 | 0 | 30 秒 |
| 合计 | 18 | 2 | 20 | 393,216 | 16,384 | 64 | 1,200 秒 |

阶段不能互借预算；重新启用 host 或 lease 不重置计数和期限。reference token 是完整转发请求的参考计数，与 provider 的实际用量分开记录。已知实际 input 阈值用于阻止后续准入，最后一个未知或超量请求仍有独立保守现金覆盖，并不谎称其实际输入绝不会超过阈值。

共同方法 reader、原 300 秒方法上限和旧 public read/write/test 限制保持不变。准备使用独立 profile/transport，方法继续使用原 profile。一个存活 backend/helper 覆盖同一个 block 的真实准备和方法执行；没有通过保存 JSON 恢复旧 epoch 的旁路。

只有经过真实 capture、extraction/prime、native compaction、artifact seal 和 controller confirmation 的检查点才能进入方法。S2 scope/revision 在 checkpoint 中封印，默认加载还要求匹配的 confirmation 和最终 outcome。迟到确认、缺少 sidecar 或只存在 core proof，都不能启动方法或下一个准备。

新 wrapper 的 `check`、`activate`、`run` 相互分离，默认只读。实际路径使用精确输入摘要、固定顺序和新私有输出目录；枚举两套 relay，按原始字节封存 ledger。准备失败、用量未知/超限/迟到、未完成 dispatch、关闭或导出失败会停止后续；普通方法的可测负面终态、测试失败或低质量不筛选后续 block。导出失败也保留已尝试身份，不能把它误报为未调用。

## 现金核对

[当天官方价格证据](deepseek-price-basis.json)仍使用输入峰值 CNY 2 / 百万 token、输出峰值 CNY 8 / 百万 token。每个 S2 scope 的已知前缀上界为 CNY 0.917504，另保留 CNY 3.00 覆盖最后未知请求；总计向分取整为 CNY 3.92，按已批准的 CNY 4.00 预留。

原未核销承诺 CNY 15.80 保留。四次准备如全部预留将达到 CNY 31.80，仍在原 CNY 100 上限内。方法另行预留且占同一总额。实际支付仍为 **null**，不是 0，也不依据 token 估价自动核销。[原账本只读核对](remote-predeployment-recovery.json)

## 激活前历史验证与证据性质

本节保留原始实现阶段的验证记录。实际部署兼容修复后的验证（22 项 wrapper、123 项研究 JavaScript、macOS Python 平台限定结果）见 [修复报告](venv-compatibility-repair.md)。

- [最终完整 Python 回归](validation/s2-full-python-qualified-summary.json)：发现 646 项，636 通过、10 跳过、0 失败；17 个执行绑定文件在整个测试期间字节不变。
- 10 项跳过中，9 项需要此检查机没有的旧固定 Python 3.10 fixture 环境；另 1 项 SDK 测试已在现有独立 Raw-RAG 环境[单独实际通过](validation/s2-isolated-sdk-boundary.txt)。跳过不冒充通过，重叠测试不累加为独立样本。
- [独立 AI 审查](independent-review.json)覆盖核心路径和 wrapper，并复现、核验关闭 checkpoint 确认、价格日期、导出后计数及依赖字节验证的问题。它不是人工科学评审。
- [日志清单](validation/log-manifest.json)保留初次失败、修正后结果和最终检查。首次全库回归暴露新 policy 未纳入旧 permit 的验证依赖；实际修复加入已验证字节执行，未删除旧失败日志。
- 原 authorization、source plan、shared budget、S1、共同 reader 和原 50-event 账本前缀均保持原字节；激活与执行事件随后追加，终态为 96 events。既有 source plan 的 `frozen:false` 保留，不改称预注册正式研究。

这些检查验证运行合同，不能代替真实模型 wire、有效任务验收、实际方法效果或完整成本。当前正式研究结果仍为 0。

## 作者与账户

单一拟作者及其姓名、机构、通讯邮箱已收到并实际保存到私有投稿记录；资助、利益关系和相关投稿均按本人“无”的陈述记录。贡献栏仍为模板，因此记录为 **not_provided**，未擅自解释为“暂无”或已满足作者条件。详见[非身份化办理状态](author-account-status.json)和[账户后续事项](account-readiness.md)。

OpenReview 注册页已准备，但本人出生日期、密码、条款及邮箱验证尚未完成，具体学生身份与入学年月尚缺。OpenAI 使用现有账户；项目密钥尚待私密接入。Cohere 无账户，固定模型可用性、计费及适用的基准测试许可尚未建立。B 保留未派发、未预留、未评分，未改换基线模型。已批准的 A/C/D 路径不受这些 B 缺项阻断，但不能据其声称完整四臂比较。
