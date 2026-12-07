# K1 执行状态与结果记录（`kv-cold-path-v1`）

状态：**离线差异表与实验协议已完成；真机 GPU 冷路径矩阵未执行（`NOT EXECUTED — GPU unavailable in current offline round`）**。
记录日期：2026-12-05。

## 1. 本轮已完成项（零付费离线交付）

- [x] 上游 vLLM `OffloadingConnector`（`CPUOffloadingSpec` / `TieringOffloadingSpec` / `fs` 二级层 / `max_load_tokens` / `max_offload_tokens` / `KVConnectorBase_V1` 调度等待态限制）逐项接口与恢复能力核查（见 `DIFFERENTIAL.md`）。
- [x] 收敛架构决策：停止自建独立 `MemexKVConnector` 传输层，明确收敛为基于上游 `OffloadingConnector` 的请求级 `max_offload_tokens` 稳定前缀边界控制与目录配额/损坏守护薄适配。
- [x] 冻结四臂对照（`A0..A3`）、身份不匹配强制重算合同、顺序重排防拼接检查、损坏注入回归与盈亏平衡复用次数 $N_{\text{break-even}}$ 计算协议（见 `PROTOCOL.md`）。
- [x] 仓库内宿主侧能力协商与 LRU 块管理单测（`packages/memex-core/lib/context-kv.js`、`context-kv-host.js`）在 Node 24 下复核通过。

## 2. 尚未执行项与阻塞边界

- [ ] **真机 GPU 最小冷路径矩阵（`128 / 512 / 2048 / 8192` × `cold/warm/restart` × `concurrency 1/4`）**：当前研发环境为无 GPU 的纯 CPU 离线容器，且按 `PLAN.zh-CN.md` 预算门控本轮新增 GPU 租用预算为 `0`。
- **引用禁令**：历史 `RTX PRO 6000 96GB` + `vLLM 0.10.2` 上的测量（`vllm-memex-kv-connector-real-7b.json` 与 dummy-weight 硬化测试）仅作历史背景存档，**不代表当前 vLLM 版本或中小显存设备上的性能优势**。待目标 GPU 环境就绪后，按 `PROTOCOL.md` 补齐实测表。
- **能力声明边界**：宿主侧 `context-kv.js` / `context-kv-host.js` 仅完成离线协议与块索引单测，**未证明且不宣称优于上游 vLLM `OffloadingConnector`**；具体 vLLM wheel/commit 绑定与冷路径吞吐/TTFT 结论须待 GPU 准入门与 canonical 账本放行后实测。
