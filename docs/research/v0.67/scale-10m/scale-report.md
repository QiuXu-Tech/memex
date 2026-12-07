# Memex 规模与并发基准自动报告（`memex-archive-scale-v2.0` · preset=`10m`）

协议版本：`v0.67-eval-protocol-1.0` · 已测缓存态：`warm_process, restarted_process_warm_fs`
OS 冷缓存控制态（`os_cold_controlled`）：`not_executed`（原因：`no_kernel_drop_caches_control_in_container`）

## 1. 语料与在线变更计数（严格映射自机器回执 JSON）

- 可见归档估算 Token：`10,000,119`（估算器：`estimateTokens(title+body)`）
- 总记录数 / 冷记录数 / 唯一正文数：`15,979` / `9,599` / `15,979`
- 逻辑原文总字节：`45,810,765` bytes
- 分项变更协议执行核对：`insert=20/20, update=15/15, archive=5/5, restore=5/5, delete=5/5`

## 2. 分阶段客户端外部延迟与质量矩阵

| Cell ID | 对照臂 | 缓存状态 | 并发度 | 计时请求数 vs 独立质量样本数 | 候选 Top-5 召回 | 严格精确接受率 | 外部 `clientElapsedMs` `p50 / p95 / p99` | 错误/超时数 |
| --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: |
| `10m/unique/c1/warm_process/mcp` | `B66` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 100.00% | —（无接受层） | 3.81 / 20.92 / 21.91 | 0 |
| `10m/unique/c1/warm_process/mcp` | `C67_off` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 100.00% | —（无接受层） | 3.21 / 21.20 / 21.98 | 0 |
| `10m/unique/c1/warm_process/mcp` | `C67_on` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 100.00% | 100.00% | 3.57 / 26.84 / 28.02 | 0 |
| `10m/unique/c1/restarted_process_warm_fs/mcp` | `B66` | `restarted_process_warm_fs` | 1 | offered_per_round=64, independent_quality_n=8 | 100.00% | —（无接受层） | 4.03 / 21.32 / 21.89 | 0 |
| `10m/unique/c1/restarted_process_warm_fs/mcp` | `C67_off` | `restarted_process_warm_fs` | 1 | offered_per_round=64, independent_quality_n=8 | 100.00% | —（无接受层） | 3.34 / 21.09 / 22.79 | 0 |
| `10m/unique/c1/restarted_process_warm_fs/mcp` | `C67_on` | `restarted_process_warm_fs` | 1 | offered_per_round=64, independent_quality_n=8 | 100.00% | 100.00% | 4.06 / 26.84 / 28.02 | 0 |
| `10m/unique/c4/warm_process/mcp` | `B66` | `warm_process` | 4 | offered_per_round=64, independent_quality_n=8 | 100.00% | —（无接受层） | 18.59 / 37.60 / 38.62 | 0 |
| `10m/unique/c4/warm_process/mcp` | `C67_off` | `warm_process` | 4 | offered_per_round=64, independent_quality_n=8 | 100.00% | —（无接受层） | 11.34 / 30.71 / 31.95 | 0 |
| `10m/unique/c4/warm_process/mcp` | `C67_on` | `warm_process` | 4 | offered_per_round=64, independent_quality_n=8 | 100.00% | 100.00% | 13.85 / 39.32 / 41.53 | 0 |
| `10m/unique/c16/warm_process/mcp` | `B66` | `warm_process` | 16 | offered_per_round=64, independent_quality_n=8 | 100.00% | —（无接受层） | 88.47 / 90.91 / 91.51 | 0 |
| `10m/unique/c16/warm_process/mcp` | `C67_off` | `warm_process` | 16 | offered_per_round=64, independent_quality_n=8 | 100.00% | —（无接受层） | 75.06 / 79.36 / 80.11 | 0 |
| `10m/unique/c16/warm_process/mcp` | `C67_on` | `warm_process` | 16 | offered_per_round=64, independent_quality_n=8 | 100.00% | 100.00% | 92.94 / 101.45 / 104.01 | 0 |
| `10m/shared-uniform/c1/warm_process/mcp` | `B66` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 83.33% | —（无接受层） | 23.30 / 118.20 / 120.58 | 0 |
| `10m/shared-uniform/c1/warm_process/mcp` | `C67_off` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 83.33% | —（无接受层） | 3.41 / 20.25 / 20.89 | 0 |
| `10m/shared-uniform/c1/warm_process/mcp` | `C67_on` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 100.00% | 83.33% | 5.00 / 26.45 / 27.17 | 0 |
| `10m/shared-uniform/c1/restarted_process_warm_fs/mcp` | `B66` | `restarted_process_warm_fs` | 1 | offered_per_round=64, independent_quality_n=8 | 83.33% | —（无接受层） | 22.41 / 117.20 / 120.63 | 0 |
| `10m/shared-uniform/c1/restarted_process_warm_fs/mcp` | `C67_off` | `restarted_process_warm_fs` | 1 | offered_per_round=64, independent_quality_n=8 | 83.33% | —（无接受层） | 4.36 / 20.68 / 21.16 | 0 |
| `10m/shared-uniform/c1/restarted_process_warm_fs/mcp` | `C67_on` | `restarted_process_warm_fs` | 1 | offered_per_round=64, independent_quality_n=8 | 100.00% | 83.33% | 5.33 / 26.98 / 27.47 | 0 |
| `10m/shared-uniform/c4/warm_process/mcp` | `B66` | `warm_process` | 4 | offered_per_round=64, independent_quality_n=8 | 83.33% | —（无接受层） | 235.04 / 328.41 / 350.99 | 0 |
| `10m/shared-uniform/c4/warm_process/mcp` | `C67_off` | `warm_process` | 4 | offered_per_round=64, independent_quality_n=8 | 83.33% | —（无接受层） | 17.94 / 33.96 / 36.41 | 0 |
| `10m/shared-uniform/c4/warm_process/mcp` | `C67_on` | `warm_process` | 4 | offered_per_round=64, independent_quality_n=8 | 100.00% | 83.33% | 26.81 / 47.85 / 53.28 | 0 |
| `10m/shared-uniform/c16/warm_process/mcp` | `B66` | `warm_process` | 16 | offered_per_round=64, independent_quality_n=8 | 83.33% | —（无接受层） | 935.79 / 962.88 / 963.67 | 0 |
| `10m/shared-uniform/c16/warm_process/mcp` | `C67_off` | `warm_process` | 16 | offered_per_round=64, independent_quality_n=8 | 83.33% | —（无接受层） | 86.13 / 92.77 / 94.81 | 0 |
| `10m/shared-uniform/c16/warm_process/mcp` | `C67_on` | `warm_process` | 16 | offered_per_round=64, independent_quality_n=8 | 100.00% | 83.33% | 119.84 / 128.62 / 131.85 | 0 |
| `10m/unscoped-default/c1/warm_process/mcp` | `B66` | `warm_process` | 1 | offered_per_round=64, independent_quality_n=8 | 50.00% | —（无接受层） | 102.05 / 169.91 / 175.70 | 0 |
| `10m/unscoped-default/c1/warm_process/mcp` | `C67_off` | `warm_process` | 1 | offered_per_round=64, independent_quality_n=8 | 50.00% | —（无接受层） | 102.03 / 171.50 / 175.13 | 0 |
| `10m/shared-zipf/c1/warm_process/mcp` | `B66` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 83.33% | —（无接受层） | 23.54 / 2654.98 / 2674.40 | 0 |
| `10m/shared-zipf/c1/warm_process/mcp` | `C67_off` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 83.33% | —（无接受层） | 4.99 / 20.18 / 20.74 | 0 |
| `10m/shared-zipf/c1/warm_process/mcp` | `C67_on` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 83.33% | 50.00% | 5.87 / 25.41 / 26.25 | 0 |
| `10m/shared-zipf/c1/restarted_process_warm_fs/mcp` | `B66` | `restarted_process_warm_fs` | 1 | offered_per_round=16, independent_quality_n=8 | 83.33% | —（无接受层） | 24.98 / 2638.84 / 2638.84 | 0 |
| `10m/shared-zipf/c1/restarted_process_warm_fs/mcp` | `C67_off` | `restarted_process_warm_fs` | 1 | offered_per_round=16, independent_quality_n=8 | 83.33% | —（无接受层） | 5.83 / 20.88 / 20.88 | 0 |
| `10m/shared-zipf/c1/restarted_process_warm_fs/mcp` | `C67_on` | `restarted_process_warm_fs` | 1 | offered_per_round=16, independent_quality_n=8 | 83.33% | 50.00% | 7.21 / 27.46 / 27.46 | 0 |
| `10m/shared-zipf/c4/warm_process/mcp` | `B66` | `warm_process` | 4 | offered_per_round=16, independent_quality_n=8 | 83.33% | —（无接受层） | 1040.31 / 3655.26 / 3655.26 | 0 |
| `10m/shared-zipf/c4/warm_process/mcp` | `C67_off` | `warm_process` | 4 | offered_per_round=16, independent_quality_n=8 | 83.33% | —（无接受层） | 32.34 / 52.21 / 52.21 | 0 |
| `10m/shared-zipf/c4/warm_process/mcp` | `C67_on` | `warm_process` | 4 | offered_per_round=16, independent_quality_n=8 | 83.33% | 50.00% | 41.36 / 67.70 / 67.70 | 0 |
| `10m/shared-zipf/c16/warm_process/mcp` | `B66` | `warm_process` | 16 | offered_per_round=16, independent_quality_n=8 | 83.33% | —（无接受层） | 4507.34 / 9053.22 / 9053.22 | 0 |
| `10m/shared-zipf/c16/warm_process/mcp` | `C67_off` | `warm_process` | 16 | offered_per_round=16, independent_quality_n=8 | 83.33% | —（无接受层） | 70.31 / 135.75 / 135.75 | 0 |
| `10m/shared-zipf/c16/warm_process/mcp` | `C67_on` | `warm_process` | 16 | offered_per_round=16, independent_quality_n=8 | 83.33% | 50.00% | 91.00 / 174.60 / 174.60 | 0 |
