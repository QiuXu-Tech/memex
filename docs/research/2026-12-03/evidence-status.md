# Memex R0 证据状态、样本暴露与账本核验报告

生成日期：2026-12-05（基于 `main` 发布提交 `3bbd1c3` / `v0.66.0` 与独立研究分支 `research/p1-evidence-verification` 快照 `4fc5f83`）。
关联机器可读台账：`research-register.json`、`exposure-register.json`；离线复核脚本：`scripts/verify-r0-register.py`。

> **概念与快照边界说明（2026-12-06 补充）**：
> 1. 本报告登记的六态（`source_candidate`、`environment_qualified`、`workflow_accepted`、`frozen`、`dispatched`、`scored`）专指**研究工作流与评测资产的生命周期阶段**（对应 `research-register.json` 的 `lifecycle_vocabulary`），与运行期检索核验器的四态证据充分性输出（`supported`、`ambiguous`、`insufficient`、`stale`）属于两个正交维度，不可混用。
> 2. 文中引用的 `4fc5f83`（公开 PR #9）与 `2e87efa6…`（2026-11-29 只读账本快照）均为历史时间点快照，不代表离线设备最新私有进展，所列历史已承诺金额亦不作为当前实时账户余额依据。

## 1. 六态生命周期汇总

所有现存材料严格按 `source_candidate`、`environment_qualified`、`workflow_accepted`、`frozen`、`dispatched`、`scored` 六态拆分登记，不将开发运行、空白评审包或环境复现折算为正式科学样本：

| 资产集合 | 总条目数 | 独立家族数 | 当前最高核验状态 | 可进入 R1 独立留出 | 可作为 R3 新先导未暴露底座 | 关键边界说明 |
| --- | ---: | ---: | --- | --- | --- | --- |
| P1 来源候选（`tasks/acquisition/`） | 16 | 16（跨 8 项目） | 12 项 `environment_qualified`；4 项受限停留在 `source_candidate` | 否 | **10 项**（扣除已暴露的 `w-101`/`w-102` 源） | `flask-5014`（对应 `#5010`/`w-101`）与 `requests-6028`（对应 `#6027`/`w-102`）已用于 S1–S3 开发尝试，已按暴露隔离 |
| P1 工作流目录（`catalog.json`） | 11 包 | 2 真实种子 + **8 合成家族（`D01–D08`）** | `w-101`/`w-102` 有开发态 `dispatched`；`workflow_accepted = 0`，`frozen = 0`，`scored = 0` | 否 | 否（全部归入开发暴露集） | `d-201`（changed）与 `d-201-unchanged` 合并计为同一家族 `D01`；每包 `prepared_review_packets=2` 为空白评审包，独立人工评审完成数为 `0` |
| PR #7/#8 证据恢复历史集（`E01–E24`） | 24 任务（72 次运行） | 24（历史封闭集） | `scored`（历史对照已完成） | 否 | 否 | 高影响无依据断言三臂均为 `0/184`，不宣称已证明幻觉率下降；模型自由对话自主触发检索未验收 |
| PR #8 100M 检索集与缺失探针 | 602 查询 + 4 探针 | 历史回归集 | `scored`（历史检索读回） | 否（仅作固定回归） | 否 | 107 个冻结负例均带显式 `source/version`；`Marigold Narrows` 与 `Indigo Lantern` 仅作 R1 固定回归，不计入留出 `N=600` |
| PR #10 范围索引基准（`209e7f6`） | 3 档规模（10M/100M/200M） | 历史工程基准 | `scored`（修复 `rowid` 前历史测量） | 否 | 否 | 仅代表 `v0.66.0` 排序修复前测量；修复后性能归入 R5 单独复测 |
| Windows `0.6B` 本地快照（`83d4694`） | 12 开发项（8 可答） | 开发探针 | 管线运行验证（可答 `3/8 < 6/8` 门槛） | 否 | 否 | 未达强 B 门槛，不构成 `0.6B`/`4B` 或正式 reader 合格证据 |
| 12 月 2 日离线设备交接项（双 4B、`C06`、`J25` 等） | 待定 | 待定 | **待核验隔离（`pending_readback_verification`）** | **禁止进入** | **禁止进入** | 设备当前离线，未读回原始产物、哈希与 canonical 账本前一律冻结在隔离区 |

## 2. 四项受限来源候选明细（不进入 `environment_qualified`）

根据 `tasks/reproduction-expansion/summary.json`（SHA-256: `0f1da4d2e326d676…`）核实，16 个候选中以下 4 项未通过环境复现资格：

1. `psf__requests-5414`（`psf/requests`）：`bounded_limitation`（3 次尝试后基线存在环境测试失败/错误）。
2. `pylint-dev__pylint-4970`（`pylint-dev/pylint`）：`setup_blocked`。
3. `sphinx-doc__sphinx-9367`（`sphinx-doc/sphinx`）：`bounded_limitation`。
4. `sympy__sympy-19637`（`sympy/sympy`）：`bounded_limitation`。

其余 12 项通过环境复现资格；扣除已用于 S1–S3 开发调度的 `pallets__flask-5014`（`w-101`）与 `psf__requests-6028`（`w-102`）后，当前可直接作为 R3 未暴露真实仓库底座的合格源共 **10 项（覆盖 6 个外部 Python 项目）**，后续若需凑齐跨 ≥8 项目的 16 个独立工作流，须在隔离条件下补充新合格源并完成完整工作流构造与验收。

## 3. 账本与付费调度门控状态

- **历史总现金上界**：人民币 `100.00` 元；**本轮新增付费实验预算**：`0.00` 元。
- **已核对快照链**：
  1. 仓库早期公开快照 `authorized-batch1/ledger/HEAD.json`：`50` 条事件（头哈希 `9daabc2b62eff8ef…`），非当前执行账本。
  2. 2026-11-29 Mac canonical 只读核查 `preparation-repair-01/ledger-readonly.json`：`96` 条事件（头哈希 `2e87efa67a511583…`），当时已承诺现金上界 `19.80` 元、剩余容量 `80.20` 元、`actual_added_cash_total = null`。
  3. S3 终态摘要 `native-supplement-03/execution-summary.json`：记录 `w-101` 第 1 重复完成 `13` 次前置/压缩调用与 `4` 次 A 臂调用后因 `scope_reference_input_budget_exhausted` 停止封存。
- **当前停止门结论**：由于 S3 之后及 12 月 2 日离线宿主机上的最新 canonical 账本尚未读回，`paid_dispatch_gate` 置为 **`HALTED_UNTIL_CANONICAL_LEDGER_READBACK`**——**暂停一切付费 API/GPU 调度**，仅推进零付费的离线研发（R1、K1 差异表、R5 复测脚本及分支治理）。

## 4. SHA-256 独立复算锚点

| 路径 | 实测 SHA-256 | 与 `PLAN.zh-CN.md` 核对 |
| --- | --- | --- |
| `p1:docs/research/p1-evidence-verification/tasks/workflows/catalog.json` | `0da0217e01754ff29c45c4adbf822e515db22fa0be0b7a7e9486a584cc4edae9` | 一致 |
| `docs/research/evidence-recovery-2026-11-26/native-freeze.json` | `a3462a20ec9c2913acf31d7aaa6f114ab3717e9c1bb796edaeb10705c9f8310d` | 一致 |
| `scripts/evidence-recovery-fixtures.py` | `79815331a6d5809fa03caad64458b40dd1bfbd6c4455faafe9d24a2401557ffa` | 一致 |
| `docs/releases/v0.66.0-validation.json` | `d7209f417b770830eba11c3738413a638631a35c31fc97acef12d663798980bc` | 新增登记 |
