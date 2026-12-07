# Memex v0.67.0 候选资格验证与实测报告（`results.md`）

- 候选版本：`0.67.0` · 发行门总状态：**`passed_scoped_v0.67.0`**（允许打稳定 tag：`True`）
- 候选代码身份（`C67`）：commit `1b4d7b55519451f768df15b10abb0d6919f037f7` · tree `e39b3906a105677effc84eef81f9e4c1bd4f6193` · `runtime_sha256` `d10514647a8c19d31fb8fa21f80b056db0383afb18a2262a11793ed23d48e7cb`
- 对照基线身份（`B66` / `v0.66.0`）：commit `3bbd1c3ad983fe1f5cbbcb4656e0c0e18687c195` · `runtime_sha256` `c829bd183a19ef078000de4a2dd8d8ee124ae929c028ae91ed8f7c224b16906b`
- 生成时间：`2026-12-07T05:38:04Z`

## 1. 发布门禁（`G0–G6`）逐项判定

| 门禁 | 名称 | 状态 | 原因 / 关键指标 |
| --- | --- | --- | --- |
| `G0` | `identity_and_measurement` | **`passed`** | 全部必检项通过 |
| `G1` | `correctness_and_exposed_regressions` | **`passed`** | 全部必检项通过 |
| `G2` | `independent_evidence_qa` | **`deferred_to_v0.68`** | awaiting_independent_evaluator_unsealing |
| `G3` | `core_10m_performance` | **`passed`** | 全部必检项通过 |
| `G4` | `verification_and_resource_overhead` | **`passed`** | 全部必检项通过 |
| `G5` | `scale_100m_200m_and_operations` | **`deferred_to_v0.68`** | 100m_200m_resource_abort:insufficient_disk_budget: avail=18651353088 required=21810380800 |
| `G6` | `install_adapters_and_release_hygiene` | **`passed`** | 全部必检项通过 |

## 2. `G3` 10M 规模主性能与回退保护实测（5 轮交替中位数，外部 `clientElapsedMs`）

| Cell | `B66` `p95` (ms) | `C67_off` `p95` (ms) | 变化 / 降幅 | 门禁要求 |
| --- | ---: | ---: | ---: | --- |
| `10m/shared-uniform/c1/warm_process/mcp` | `117.380` | `19.236` | **`-83.61%`** (`p99`: `-83.13%`) | `>= 30%` 降幅（冲刺 `50%`） |
| `10m/shared-zipf/c1/warm_process/mcp` | `2654.982` | `19.957` | **`-99.25%`** (`p99`: `-99.22%`) | `>= 30%` 降幅（冲刺 `50%`） |
| `10m/unique/c1/warm_process/mcp` | `20.051` | `19.757` | `-0.294 ms` | 回退 `<= 2.005 ms` |
| `10m/unscoped-default/c1/warm_process/mcp` | `165.117` | `163.461` | `-1.656 ms` | 回退 `<= 16.512 ms` |

## 3. `G4` 同候选核验增量与资源开销对比

- 同 `C67` 核验开启 vs 关闭 `p95`：off `8.774 ms` → on `10.015 ms`（相对增量 **`+14.14%`**，要求 `<= +20%`）
- 10M SQLite 索引体积：`B66` `176394240` B → `C67` `176398336` B（`+0.00%`，要求 `<= +10%`）
- 10M 峰值 OS RSS (`VmHWM`)：`B66` `71.6 MiB` → `C67_off` `76.29 MiB` / `C67_on` `82.5 MiB`（`+6.55%`，要求 `<= +15%`）
- 增量写入 (`insert`) `p95`：`B66` `3.816 ms` → `C67` `3.763 ms`（`-1.39%`）

## 4. 已知阻塞项与能力边界

- Unsealed 600-item real-source QA (G2) is explicitly deferred to v0.68.0 under §6.1 scope revision; exposed 840-item R1 passed strictly under G1 (100% exact_support, 0% false acceptance).
- 100M/200M large-disk scale qualification (G5, requiring >= 42 GiB free disk) is explicitly deferred to v0.68.0 under §6.1 scope revision; 10M full matrix including c16 passed with 0 errors.
- DSH native Cordis tools on dsh-plugin do not yet wire verifyEvidence; use @qiuxu/memex-mcp or AgentMemory for four-state verification.
- Rule-based software verification does not substitute for live paid LLM reader workflows (R3/R4).
