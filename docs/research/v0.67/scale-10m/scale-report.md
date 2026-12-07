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
| `10m/unique/c1/warm_process/mcp` | `B66` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 100.00% | —（无接受层） | 3.67 / 20.05 / 20.58 | 0 |
| `10m/unique/c1/warm_process/mcp` | `C67_off` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 100.00% | —（无接受层） | 2.98 / 19.76 / 20.61 | 0 |
| `10m/unique/c1/warm_process/mcp` | `C67_on` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 100.00% | 100.00% | 3.48 / 24.36 / 25.20 | 0 |
| `10m/unique/c1/restarted_process_warm_fs/mcp` | `B66` | `restarted_process_warm_fs` | 1 | offered_per_round=64, independent_quality_n=8 | 100.00% | —（无接受层） | 3.94 / 19.62 / 20.57 | 0 |
| `10m/unique/c1/restarted_process_warm_fs/mcp` | `C67_off` | `restarted_process_warm_fs` | 1 | offered_per_round=64, independent_quality_n=8 | 100.00% | —（无接受层） | 3.40 / 19.45 / 22.25 | 0 |
| `10m/unique/c1/restarted_process_warm_fs/mcp` | `C67_on` | `restarted_process_warm_fs` | 1 | offered_per_round=64, independent_quality_n=8 | 100.00% | 100.00% | 3.98 / 25.18 / 26.87 | 0 |
| `10m/unique/c4/warm_process/mcp` | `B66` | `warm_process` | 4 | offered_per_round=64, independent_quality_n=8 | 100.00% | —（无接受层） | 17.96 / 34.97 / 36.22 | 0 |
| `10m/unique/c4/warm_process/mcp` | `C67_off` | `warm_process` | 4 | offered_per_round=64, independent_quality_n=8 | 100.00% | —（无接受层） | 11.24 / 29.96 / 32.53 | 0 |
| `10m/unique/c4/warm_process/mcp` | `C67_on` | `warm_process` | 4 | offered_per_round=64, independent_quality_n=8 | 100.00% | 100.00% | 13.43 / 37.77 / 39.54 | 0 |
| `10m/unique/c16/warm_process/mcp` | `B66` | `warm_process` | 16 | offered_per_round=64, independent_quality_n=8 | 100.00% | —（无接受层） | 81.31 / 85.75 / 86.05 | 0 |
| `10m/unique/c16/warm_process/mcp` | `C67_off` | `warm_process` | 16 | offered_per_round=64, independent_quality_n=8 | 100.00% | —（无接受层） | 70.16 / 75.64 / 77.56 | 0 |
| `10m/unique/c16/warm_process/mcp` | `C67_on` | `warm_process` | 16 | offered_per_round=64, independent_quality_n=8 | 100.00% | 100.00% | 87.91 / 93.92 / 96.47 | 0 |
| `10m/shared-uniform/c1/warm_process/mcp` | `B66` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 83.33% | —（无接受层） | 24.31 / 117.38 / 119.41 | 0 |
| `10m/shared-uniform/c1/warm_process/mcp` | `C67_off` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 83.33% | —（无接受层） | 3.59 / 19.24 / 20.15 | 0 |
| `10m/shared-uniform/c1/warm_process/mcp` | `C67_on` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 100.00% | 83.33% | 4.73 / 24.72 / 25.84 | 0 |
| `10m/shared-uniform/c1/restarted_process_warm_fs/mcp` | `B66` | `restarted_process_warm_fs` | 1 | offered_per_round=64, independent_quality_n=8 | 83.33% | —（无接受层） | 24.16 / 117.91 / 119.81 | 0 |
| `10m/shared-uniform/c1/restarted_process_warm_fs/mcp` | `C67_off` | `restarted_process_warm_fs` | 1 | offered_per_round=64, independent_quality_n=8 | 83.33% | —（无接受层） | 4.13 / 19.89 / 21.67 | 0 |
| `10m/shared-uniform/c1/restarted_process_warm_fs/mcp` | `C67_on` | `restarted_process_warm_fs` | 1 | offered_per_round=64, independent_quality_n=8 | 100.00% | 83.33% | 5.03 / 25.53 / 27.09 | 0 |
| `10m/shared-uniform/c4/warm_process/mcp` | `B66` | `warm_process` | 4 | offered_per_round=64, independent_quality_n=8 | 83.33% | —（无接受层） | 237.35 / 332.68 / 351.44 | 0 |
| `10m/shared-uniform/c4/warm_process/mcp` | `C67_off` | `warm_process` | 4 | offered_per_round=64, independent_quality_n=8 | 83.33% | —（无接受层） | 17.94 / 33.76 / 37.17 | 0 |
| `10m/shared-uniform/c4/warm_process/mcp` | `C67_on` | `warm_process` | 4 | offered_per_round=64, independent_quality_n=8 | 100.00% | 83.33% | 25.40 / 45.96 / 51.37 | 0 |
| `10m/shared-uniform/c16/warm_process/mcp` | `B66` | `warm_process` | 16 | offered_per_round=64, independent_quality_n=8 | 83.33% | —（无接受层） | 929.00 / 955.98 / 956.36 | 0 |
| `10m/shared-uniform/c16/warm_process/mcp` | `C67_off` | `warm_process` | 16 | offered_per_round=64, independent_quality_n=8 | 83.33% | —（无接受层） | 82.42 / 88.22 / 88.96 | 0 |
| `10m/shared-uniform/c16/warm_process/mcp` | `C67_on` | `warm_process` | 16 | offered_per_round=64, independent_quality_n=8 | 100.00% | 83.33% | 112.46 / 122.70 / 124.58 | 0 |
| `10m/unscoped-default/c1/warm_process/mcp` | `B66` | `warm_process` | 1 | offered_per_round=64, independent_quality_n=8 | 50.00% | —（无接受层） | 100.98 / 165.12 / 174.06 | 0 |
| `10m/unscoped-default/c1/warm_process/mcp` | `C67_off` | `warm_process` | 1 | offered_per_round=64, independent_quality_n=8 | 50.00% | —（无接受层） | 100.70 / 163.46 / 168.50 | 0 |
| `10m/shared-zipf/c1/warm_process/mcp` | `B66` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 83.33% | —（无接受层） | 23.54 / 2654.98 / 2674.40 | 0 |
| `10m/shared-zipf/c1/restarted_process_warm_fs/mcp` | `B66` | `restarted_process_warm_fs` | 1 | offered_per_round=16, independent_quality_n=8 | 83.33% | —（无接受层） | 24.98 / 2638.84 / 2638.84 | 0 |
| `10m/shared-zipf/c4/warm_process/mcp` | `B66` | `warm_process` | 4 | offered_per_round=16, independent_quality_n=8 | 83.33% | —（无接受层） | 1040.31 / 3655.26 / 3655.26 | 0 |
| `10m/shared-zipf/c16/warm_process/mcp` | `B66` | `warm_process` | 16 | offered_per_round=16, independent_quality_n=8 | 83.33% | —（无接受层） | 4507.34 / 9053.22 / 9053.22 | 0 |
| `10m/shared-zipf/c1/warm_process/mcp` | `C67_off` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 83.33% | —（无接受层） | 4.81 / 19.96 / 20.78 | 0 |
| `10m/shared-zipf/c1/warm_process/mcp` | `C67_on` | `warm_process` | 1 | offered_per_round=1000, independent_quality_n=8 | 83.33% | 50.00% | 5.74 / 25.28 / 26.16 | 0 |
| `10m/shared-zipf/c1/restarted_process_warm_fs/mcp` | `C67_off` | `restarted_process_warm_fs` | 1 | offered_per_round=16, independent_quality_n=8 | 83.33% | —（无接受层） | 5.53 / 20.91 / 20.91 | 0 |
| `10m/shared-zipf/c1/restarted_process_warm_fs/mcp` | `C67_on` | `restarted_process_warm_fs` | 1 | offered_per_round=16, independent_quality_n=8 | 83.33% | 50.00% | 6.87 / 26.65 / 26.65 | 0 |
| `10m/shared-zipf/c4/warm_process/mcp` | `C67_off` | `warm_process` | 4 | offered_per_round=16, independent_quality_n=8 | 83.33% | —（无接受层） | 31.83 / 52.30 / 52.30 | 0 |
| `10m/shared-zipf/c4/warm_process/mcp` | `C67_on` | `warm_process` | 4 | offered_per_round=16, independent_quality_n=8 | 83.33% | 50.00% | 40.20 / 66.52 / 66.52 | 0 |
| `10m/shared-zipf/c16/warm_process/mcp` | `C67_off` | `warm_process` | 16 | offered_per_round=16, independent_quality_n=8 | 83.33% | —（无接受层） | 68.49 / 131.30 / 131.30 | 0 |
| `10m/shared-zipf/c16/warm_process/mcp` | `C67_on` | `warm_process` | 16 | offered_per_round=16, independent_quality_n=8 | 83.33% | 50.00% | 86.05 / 166.16 / 166.16 | 0 |
