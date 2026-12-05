# K1 实验协议：KV 最小冷路径验证与盈亏平衡测试（`kv-cold-path-v1`）

状态：离线协议已定稿；GPU 实测待目标设备与预算就绪后执行。
前置文档：`docs/research/kv-cold-path-v1/DIFFERENTIAL.md`、`docs/research/2026-12-03/PLAN.zh-CN.md` 第 9 节。

## 1. 预登记环境与缓存身份清单（任一不匹配必须按 Miss 重算）

启动测试前必须在 `RESULTS.md` 冻结以下全部身份字段；任何一项变化若仍命中旧冷块即判定为**隔离失效（阻断级失败）**：

- `vllm_version`、`vllm_git_sha`、`torch_version`、`cuda_driver_runtime`、`gpu_model`、`total_vram_mib`、`gpu_memory_utilization`
- `model_id`、`weights_revision_sha256`、`quantization_dtype`（严禁用 dummy random weights 充当质量或真实延迟证据）
- `tokenizer_id`、`chat_template_sha256`、`rope_scaling_config`、`block_size`、`tensor_parallel_size`、`lora_adapter_id`
- `python_hash_seed`（跨进程复测强制固定 `PYTHONHASHSEED=0`）与 `tenant_workspace_scope_id`

## 2. 四臂对照定义（同模型、同请求序列、同采样参数 `temperature=0`）

1. **`A0_no_cache`**：`--no-enable-prefix-caching`，无外部连接器（纯重算基线）。
2. **`A1_native_prefix`**：启用 vLLM 原生 GPU APC（`--enable-prefix-caching`），不挂载 `OffloadingConnector`（热路径上限与进程重启归零对照）。
3. **`A2_upstream_offload_fs`**：启用原生 APC + 上游 `OffloadingConnector`（`spec_name: "TieringOffloadingSpec"`, `secondary_tiers: [{"type": "fs", ...}]`），默认全前缀卸载。
4. **`A3_memex_thin_adapter`**：在 `A2` 基础上仅通过 Memex 物化器边界传入 `kv_transfer_params.max_offload_tokens`（对齐稳定前缀块边界）+ 独立作用域目录配额守护与损坏文件回退检查。

## 3. 最小验证矩阵与强制冷控制

- **前缀长度档位**：`128`、`512`、`2048`、`8192` tokens（若目标 GPU 显存不足 `8192` 并发档位，按实际显存上限事前登记裁剪，不得事后静默删减失败点）。
- **状态路径（每档必测）**：
  1. **首次冷写入（Cold Write）**：空 GPU 缓存 + 空磁盘目录，记录完整首次写入开销 $T_{\text{store}}$ 与落盘字节数。
  2. **内存热命中（Warm HBM/CPU Hit）**：同进程紧邻二次请求，验证原生热路径未被劣化。
  3. **进程销毁重启冷恢复（Forced-Cold Restart Hit）**：彻底终止 vLLM 进程、清空 GPU 显存与页缓存（或新起独立引擎实例指向同一 `root_dir`）后重发同前缀请求，核验 Prometheus 指标 `vllm:kv_offload_load_bytes > 0` 确认冷恢复真实发生，记录 $T_{\text{cold-hit}}$。
  4. **顺序突变拒绝测试（Reordered-Span Miss Check）**：交换物化窗口内部两个记忆块顺序（总 token 相同），确认不发生非法旧 KV 拼接且与 `A0_no_cache` 输出一致。
  5. **损坏回退与配额压力测试（Fault & Quota Injection）**：截断/翻转二级目录中任一 `.bin` 冷块字节，验证引擎或薄适配层安全回退重算（无崩溃、无乱码输出）。
- **并发档位**：`concurrency = 1` 与 `concurrency = 4`（重点观测 vLLM Issue `#70051` 所述慢盘提升期间是否阻塞或饿死其他就绪请求）。

## 4. 观测指标与盈亏平衡（Break-Even）判据

- **输出一致性合同**：贪婪解码（`temperature=0, max_tokens=64`）下，`A2/A3` 冷恢复输出 token 序列须与 `A0_no_cache` 完全一致（FP16/AWQ 算子级微小浮点扰动下，首步 top-5 logprobs 最大绝对偏差 $\le 10^{-2}$ 且首 32 token 贪婪序列一致）。
- **性能与成本指标**：TTFT（ms）、端到端延迟（ms）、吞吐（tok/s）、GPU/CPU 峰值内存（MiB）、磁盘占用（MiB）、首次写入额外耗时 $\Delta T_{\text{write}} = T_{\text{store}} - T_{\text{A0}}$、单次冷恢复净节省 $\Delta T_{\text{save}} = T_{\text{A0}} - T_{\text{cold-hit}}$。
- **盈亏平衡复用次数**：
  $$N_{\text{break-even}} = \left\lceil \frac{\max(0,\; T_{\text{store}} - T_{\text{A0}})}{T_{\text{A0}} - T_{\text{cold-hit}}} \right\rceil \quad (\text{仅当 } T_{\text{cold-hit}} < T_{\text{A0}} \text{ 时有效；否则记为 } \infty)$$

## 5. 验收与停止规则

- 若某前缀档位下 $T_{\text{cold-hit}} \ge T_{\text{A0}}$（冷读慢于重算）或 $N_{\text{break-even}} > 5$（超出常规跨重启会话复用频次），则该档位判定无实际冷落盘收益，由 `max_offload_tokens: 0` 直接跳过。
- 若 `A2_upstream_offload_fs` 在真实负载下已满足延迟与恢复要求且 `A3` 无显著增益，停止维护额外适配代码，仅保留配置指南。
