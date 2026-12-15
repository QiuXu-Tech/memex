# 投稿与固定基线账户：当前接入状态

更新：2026-11-29，Asia/Taipei。本页更新当前状态；早先 `artifacts/native-supplement-02/account-readiness.md` 是历史办理快照，不应再用作当前待办清单。

## 投稿资料

单一作者的正式署名、机构、联系邮箱及无资助、无相关利益关系、无相关在投或已发表工作的声明均已收到并存入私有投稿记录。按作者选择，当前稿件不单列可选的详细个人贡献段落；必要的 AI 使用披露保留。最终全文审阅及具体版本的投稿确认仍在结果完成后办理。

作者已提供并确认 ORCID 和 OpenReview Profile ID，已保存到当前私有作者记录；ORCID 的 16 位格式及校验位通过检查。投稿表单使用作者指定的 Profile ID，署名版作者元数据使用其指定 ORCID，不再把“注册账户、提供标识”列为待办。公开页面读取未能完成独立核验，因此实际档案的完整性、活跃状态和投稿额度在正式提交前检查；收到标识不被写成已经核验这些事项。[1][2][8]

TMLR 使用双盲审稿：姓名、机构、邮箱、ORCID、OpenReview ID 与个人档案链接保存在投稿元数据和私有署名资料中，不加入匿名稿、PDF metadata 或匿名源码 ZIP。单独作者元数据更新不改变匿名内容；本轮匿名稿的重编来自 S3 实际开发观察更新。[8]

## 固定 B 基线

冻结配置仍为官方 RAW-RAG 上游 `95639191e9547219b426710e50fe1a36235e26fc`、OpenAI `text-embedding-3-small` 与 Cohere `rerank-v3.5`。没有替换成其他供应商或其他 reranker。

2026-11-29 在指定 Mac 的现有隔离环境重新执行 constructor-only 检查：**通过**。核验了上游提交及 9 份固定源码、精确 `cl100k_base` 缓存、真实 SDK 构造和计量 hooks；所有客户端只绑定未使用的 loopback 地址。模型请求、发送观测、秘密读取及 `.env` 读取均为 0。这证明依赖可构造，不证明远端身份认证或检索性能。结果见 [baseline-readiness.json](artifacts/preparation-repair-01/baseline-readiness.json)。

| 项目 | 当前核验结果 | 剩余条件 |
| --- | --- | --- |
| OpenAI | 作者已确认有可用账户并选择沿用；项目指定凭据文件及相关环境变量未配置 | 通过私密配置接入现有 key；核验该账户的 embedding 可用性及适用计费 |
| Cohere | 作者此前表示没有账户；本项目无 rerank 凭据 | 账户接入、固定 `rerank-v3.5` 的实际可用性、适用价格与研究使用条件 |
| 本地依赖 | 上游、分词器、SDK 与 hooks 检查通过 | 无需因缺 key 重装已合格依赖 |
| 实验状态 | B 未派发、未预留、未评分 | 新的完整配对计划、真实活跃 parent/helper 及独立费用准入；S3 虽已封存 checkpoint，其 backend/helper 已关闭 |

OpenAI 官方模型页当前列出 `text-embedding-3-small` 每百万 tokens 0.02 美元的公开价；账户账单、汇率和最终人民币预留仍须按实际适用条件核实。[3] Cohere 当前模型目录仍列出 `rerank-v3.5`，但本轮读取的公开价格页不足以建立该固定版本的账户单价；不能套用其他版本的价格。[4][5]

Cohere 的公开条款对基准测试和性能评测用途列有具体限制。该项目涉及公开比较研究，因此在调用固定 B 前需要确认本项目适用的服务条件或取得相应许可，不能把试用账户等同于已获得许可。已另备一封询问固定模型、价格及研究许可的邮件草稿，**未发送**。[6][7]

Cohere 官方提供免费、有限额的 trial key（每月 1,000 API 调用；Rerank 10 请求/分钟）；若实际账户、固定模型和研究用途条件允许，不必预先升级 production。试用限额不替代本项目自己的执行与现金准入。[9]

凭据不进入聊天、论文、代码仓库或公开日志。本轮只核验本项目指定位置的存在性，没有扫描其他项目的秘密，也没有新建 key、充值或购买服务。

## 官方来源

1. [OpenReview：Signing up](https://docs.openreview.net/getting-started/creating-an-openreview-profile/signing-up-for-openreview)
2. [OpenReview：Institutional data](https://docs.openreview.net/getting-started/creating-an-openreview-profile/entering-institutional-data)
3. [OpenAI：text-embedding-3-small](https://developers.openai.com/api/docs/models/text-embedding-3-small)
4. [Cohere：Models](https://docs.cohere.com/docs/models)
5. [Cohere：Pricing](https://cohere.com/pricing)
6. [Cohere：Terms of Use](https://cohere.com/terms-of-use)
7. [Cohere：Commercial SaaS Agreement](https://cohere.com/saas-agreement)
8. [TMLR：Author Guidelines](https://jmlr.org/tmlr/author-guide.html)

9. [Cohere：API key types and rate limits](https://docs.cohere.com/docs/rate-limits)
