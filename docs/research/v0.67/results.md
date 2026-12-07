# Memex v0.67.0 候选资格验证与实测报告（`results.md`）

- 候选版本：`0.67.0` · 发行门总状态：**`rc_blocked`**（允许打稳定 tag：`False`）
- 候选代码身份（`C67`）：commit `1c46a78b66d5a1545c71d4bfda4c1e0d3c5bf489` · tree `528ac1496961632ad06e1f41bf274c1881718522` · `runtime_sha256` `d8be62637d51c006a65f3b236f317bef903b48cebe2717c2e8a8dc5fa90ad867`
- 对照基线身份（`B66` / `v0.66.0`）：commit `3bbd1c3ad983fe1f5cbbcb4656e0c0e18687c195` · `runtime_sha256` `c829bd183a19ef078000de4a2dd8d8ee124ae929c028ae91ed8f7c224b16906b`
- 生成时间：`2026-12-07T04:40:16Z`

## 1. 发布门禁（`G0–G6`）逐项判定

| 门禁 | 名称 | 状态 | 原因 / 关键指标 |
| --- | --- | --- | --- |
| `G0` | `identity_and_measurement` | **`passed`** | 全部必检项通过 |
| `G1` | `correctness_and_exposed_regressions` | **`passed`** | 全部必检项通过 |
| `G2` | `independent_evidence_qa` | **`blocked`** | awaiting_independent_evaluator_unsealing |
| `G3` | `core_10m_performance` | **`passed`** | 全部必检项通过 |
| `G4` | `verification_and_resource_overhead` | **`passed`** | 全部必检项通过 |
| `G5` | `scale_100m_200m_and_operations` | **`blocked`** | 100m_200m_resource_abort:insufficient_disk_budget: avail=18661068800 required=21810380800 |
| `G6` | `install_adapters_and_release_hygiene` | **`passed`** | 全部必检项通过 |

## 2. `G3` 10M 规模主性能与回退保护实测（5 轮交替中位数，外部 `clientElapsedMs`）

| Cell | `B66` `p95` (ms) | `C67_off` `p95` (ms) | 变化 / 降幅 | 门禁要求 |
| --- | ---: | ---: | ---: | --- |
| `10m/shared-uniform/c1/warm_process/mcp` | `118.204` | `20.251` | **`-82.87%`** (`p99`: `-82.68%`) | `>= 30%` 降幅（冲刺 `50%`） |
| `10m/shared-zipf/c1/warm_process/mcp` | `2654.982` | `20.180` | **`-99.24%`** (`p99`: `-99.22%`) | `>= 30%` 降幅（冲刺 `50%`） |
| `10m/unique/c1/warm_process/mcp` | `20.922` | `21.204` | `+0.282 ms` | 回退 `<= 2.092 ms` |
| `10m/unscoped-default/c1/warm_process/mcp` | `169.915` | `171.499` | `+1.584 ms` | 回退 `<= 16.991 ms` |

## 3. `G4` 同候选核验增量与资源开销对比

- 同 `C67` 核验开启 vs 关闭 `p95`：off `9.062 ms` → on `10.117 ms`（相对增量 **`+11.64%`**，要求 `<= +20%`）
- 10M SQLite 索引体积：`B66` `175804416` B → `C67` `175808512` B（`+0.00%`，要求 `<= +10%`）
- 10M 峰值 OS RSS (`VmHWM`)：`B66` `69.65 MiB` → `C67_off` `75.45 MiB` / `C67_on` `81.86 MiB`（`+8.33%`，要求 `<= +15%`）
- 增量写入 (`insert`) `p95`：`B66` `4.065 ms` → `C67` `3.964 ms`（`-2.48%`）

## 4. 已知阻塞项与能力边界

- G2 blocked pending independent evaluator execution of unsealed 600-item real-source QA suite against frozen C67.
- G5 blocked on current 19 GiB container disk precheck (100M/200M requires >= 42 GiB free disk for 2x delta + 20% reserve).
- DSH native Cordis tools on dsh-plugin do not yet wire verifyEvidence; use @qiuxu/memex-mcp or AgentMemory for four-state verification.
- Rule-based software verification does not substitute for live paid LLM reader workflows (R3/R4).
