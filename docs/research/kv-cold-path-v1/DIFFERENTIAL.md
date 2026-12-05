# K1 差异审计表：Memex KV 连接需求 vs. 上游 vLLM `OffloadingConnector`

日期：2026-12-05 · 关联计划：`docs/research/2026-12-03/PLAN.zh-CN.md` 第 9 节（K1）。
基线核对对象：
- 仓库侧：`packages/memex-core/lib/context-kv.js`（`v0.12.0` 宿主能力协商契约）、`packages/memex-core/lib/context-kv-host.js`，以及历史 `MemexKVConnector` 实验产物（`vllm-memex-kv-connector-real-7b.json`、`vllm-memex-kv-connector-7b-hardening.json`、`kv-length-crossover.json`，测于 `vLLM 0.10.2` + `RTX PRO 6000 96GB`）。
- 上游侧：vLLM V1 架构下的 [`OffloadingConnector`](https://github.com/vllm-project/vllm/blob/main/vllm/distributed/kv_transfer/kv_connector/v1/offloading_connector.py)（继承 `KVConnectorBase_V1, SupportsHMA`）与官方 KV Offloading 指南（核对版本 `v0.26.0`–`v0.34.0` 文档树及 2026-11-25 调度器预分配 RFC `#70051`）。

> **版本冻结提示**：上游 `KVConnectorBase_V1`、`OffloadingSpec`、`max_load_tokens` 与 `max_offload_tokens` 在 vLLM 源码中仍带有 `experimental and subject to change` 警告。启动任何真机 GPU 实验前，必须在 `PROTOCOL.md` 中先锁定精确 `vllm` wheel 版本与 commit SHA。

## 1. 接口、兼容性与失效恢复逐项差异表

| 维度 | 历史 `MemexKVConnector`（`vLLM 0.10.2` 原型） | 上游 vLLM `OffloadingConnector`（`v0.26.0`–`v0.34.0`） | 覆盖判定与工程结论 |
| --- | --- | --- | --- |
| **热/冷多级缓存分层** | 自定义外部磁盘连接器 + v0.31 手工混合路由（热走原生 GPU prefix cache，冷落盘） | 原生内置两级架构：`CPUOffloadingSpec`（单层锁页内存 DMA）与 `TieringOffloadingSpec`（CPU 一级缓存 + 有序二级存储链 `fs` / `obj` / `p2p`） | **上游已完整覆盖且更优**：GPU↔CPU 采用异步 `cudaMemcpyAsync` DMA 与连续物理块布局，无需 Memex 自维护底层张量搬运 |
| **本地磁盘持久化与跨重启复用** | 按前缀目录逐层写文件（可选 gzip，实测 gzip 使命中延迟由 `0.135s` 升至 `0.427s`） | `secondary_tiers: [{"type": "fs", "root_dir": "..."}]`，独立读写线程池（默认 `n_read_threads=16, n_write_threads=16`），分片目录 `<model>_<digest>/<model>_<digest>_r<rank>/<hhh>/<hh>_g<group_idx>/<hash_hex>.bin` 跨重启持久保存 | **上游已覆盖持久化主路径**；历史原型中的同步 gzip 在冷恢复路径上得不偿失，不应继续保留 |
| **按请求选择性卸载与强制冷控制** | 自定义 `min_prefix_tokens` 阈值与手工测试开关 | 原生支持请求级 `kv_transfer_params`：`max_offload_tokens`（仅卸载前 $N$ 个稳定前缀 token，跳过尾部瞬态对话）与 `max_load_tokens: 0`（单请求禁用外部加载、保留或隔离热缓存） | **上游已原生匹配 Memex 窗口物化边界**：Memex 只需将稳定前缀长度写入 `max_offload_tokens`，无需修改 vLLM 引擎 |
| **跨进程哈希与身份隔离（安全边界）** | 自定义 `tenant` 字段隔离（如 `"tenant": "real7b"`），手工绑定模型配置 | 目录级 `<digest>` 仅哈希引擎运行配置（模型、block_size、并行度、dtype）；块级链式哈希默认基于固定 `NONE_HASH`（若开启 `xxhash`/`xxhash_cbor` 则每进程随机种子，须显式固定 `PYTHONHASHSEED`）。**无内建多租户/会话 ACL** | **存在真实缺口（Gap 1 — 租户与作用域隔离）**：多会话共享同一 vLLM 实例与 `fs` 目录时，不同 `L2/L3` 作用域若前缀 token 相同会共享块，且缺省未绑定 Memex 侧模板/适配器修订号；需在适配层通过作用域前缀 token 盐或分目录隔离 |
| **磁盘容量上限、淘汰与孤儿清理** | 原型在 `maxCacheMiB: 100` 下实现目录级 LRU 淘汰（8 前缀淘汰 5 个，维持 `84 MiB`） | CPU 一级层支持 `lru`/`arc` 及进程外 `CachePolicy`（`cache_policy_module_path`）；**但 `fs` 二级层不自动淘汰旧块**，配置变更产生的旧 `<model>_<digest>` 目录保持孤儿留存 | **存在真实缺口（Gap 2 — 二级磁盘配额 GC）**：小磁盘宿主机长期运行会写满存储；可通过进程外 `SecondaryTierManager`（`module_path`）或外部配额守护补齐，无需 fork vLLM |
| **损坏检测、原子写入与降级重算** | 硬化测试验证单层 `.gz` 损坏后自动剔除损坏目录并回退正常重算（HTTP 200，无 500） | `canonical_layout` 不兼容时启动期快速失败；P2P 超时拒绝后自动回退本地 prefill；但 `fs` 二级层静默位翻转/半写文件缺少独立端到端校验和审计回执 | **存在轻度缺口（Gap 3 — 冷块完整性校验与回退审计）**：需在薄封装 `SecondaryTierManager` 或测试协议中强制做半写/损坏注入回归，确认 `0` 次 HTTP 500 且输出 logits 在容差内 |
| **重排/非前缀片段拼接（任意块组装）** | `context-kv.js` 预留了 `token-spans` 与 `paged-kv` 能力协商，但真实 GPU 验证仅覆盖严格前缀（`alignedPrefixTokens: 1488`） | 严格基于前缀链哈希（`parent_hash` + `token_ids` + 固定 RoPE 位置编码）；若中间记录被剔除或重排，后续块哈希与位置编码全部失效，必须重算 | **物理与协议共同硬约束**：无论上游还是 Memex，均**严禁在改变文本顺序后直接拼接原 KV**；必须配合 Memex 预算单调前缀组装（`Nested-Monotonic` / `timeline-exact`）保持稳定前缀 |
| **慢速冷存储下调度器阻塞行为** | 单进程低并发原型未暴露多请求排队饥饿 | vLLM V1 当前已知痛点（Issue `#70051`，2026-11-25）：外部慢速查找/提升在 `KVConnectorBase_V1` 下要么每步轮询 `(None, False)`，要么在 `WAITING_FOR_REMOTE_KVS` 下提前占死空 GPU 块，在小显存卡上易引发并发抖动 | **关键运行风险（Gap 4 — 小显存并发回退风险）**：旧 `96GB` Blackwell 数据绝不可外推至 16GB–24GB 消费卡；真机矩阵必须实测并发 `1` vs `4` 下的排队延迟与 GPU 块占用 |

## 2. 核心结论：停止自建底层连接器，收敛为上游薄适配

根据 `PLAN.zh-CN.md` 第 9 节停止条件（*“若上游已覆盖需求并占优，停止自建生产连接器，保留适配与文档即可”*）：

1. **不再维护独立的 `MemexKVConnector`（`KVConnectorBase_V1` 全量子类）**：vLLM `OffloadingConnector` + `TieringOffloadingSpec (type="fs")` 已经在引擎内部用 C++/CUDA 异步 DMA 和多线程 I/O 解决了历史原型的全部传输瓶颈，并且支持免入侵的 `module_path`（自定义 `SecondaryTierManager`）与 `cache_policy_module_path`（自定义 `CachePolicy`）。
2. **Memex 侧唯一有价值的薄适配边界**：
   - **请求参数适配**：由 Memex `context-materializer` 计算稳定前缀 token 边界，在发往本地 vLLM 的请求中附带 `kv_transfer_params: { "max_offload_tokens": <aligned_stable_prefix_tokens> }`，使冷盘只持久化可跨轮复用的稳定记忆窗口，避免每次把尾部临时指令刷入磁盘。
   - **安全与配额守卫**：为每个隔离工作区/租户分配受控子目录（或前缀标识），并在宿主机侧配置有界磁盘 GC 与损坏自动清理检查。
3. **准入门槛**：在具备目标小显存/中显存 GPU 环境并跑完 `PROTOCOL.md` 四臂强制冷路径矩阵、证明包含首次写入成本在内的盈亏平衡复用次数 $N_{\text{break-even}}$ 合理之前，**不将任何 KV 后端合入 Memex 默认发行路径**。
