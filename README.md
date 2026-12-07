# `@qiuxu/memex` — DeepSeek Harness (`dsh-plugin`) Bundle

[![CI](https://github.com/QiuXu-Tech/memex/actions/workflows/ci.yml/badge.svg?branch=dsh-plugin)](https://github.com/QiuXu-Tech/memex/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

> **分支说明 / Branch Notice:** 本分支（`dsh-plugin`，当前同步自 `main` `0.67.0-rc`）专为 **DeepSeek Harness (`>=0.2.1-rc.3 <0.2.2`)** 提供开箱即用的 Cordis 插件 Bundle（根 `package.json` 直接声明 `dsh.bundle` 并预构建内置运行时模块）。通用 Agent（Claude Code、OpenAI Codex、标准 MCP 客户端）与研究主线请切换至 [`main`](https://github.com/QiuXu-Tech/memex/tree/main) 分支。

## 功能概览

`@qiuxu/memex` 为 DeepSeek Harness 提供本地无损额外上下文与可追溯证据归档：

- **L1 → L2/L3 自动接管（Eviction Seam）**：接入宿主 `compaction/prune` 与消息替换接口，将滑出原生窗口的原文归档至会话私有 `L2`（10M tokens）或工作区共享 `L3`（100M tokens）。
- **粘性双层开关与敏感信息保护**：输入框上下文环“额外上下文”弹窗与“记忆”Web 面板一键开启 `L2 / L3`；形如密钥/凭证的片段优先路由至私有 `L2`。
- **SQLite + FTS5 自适应混合检索与工具集**：默认暴露 `memory_search`、`memory_open`、`memory_write`、`memory_set_status` 四个核心工具；开启 `advancedTools: true`（或 MCP `--all-tools`）时额外提供 `memory_compress`、`memory_forget`、`memory_grep`、`memory_index`、`memory_list`、`memory_restore` 六个维护工具。底层与 `main` 共享 `@qiuxu/memex-core`（含 `0.67.0-rc` 自适应 `source_first` / `fts_first` 检索计划、零写健康重开快路径与请求内 `revision` 一致性读复用）。
- **核验边界说明（`D04`）**：`dsh-plugin` 上的 DSH Cordis 原生工具封装（`@qiuxu/memex/tools`）当前**尚未透传 `verifyEvidence`**；如需启用四态规则证据核验（`supported` / `ambiguous` / `insufficient` / `stale`），请通过 `@qiuxu/memex-mcp --evidence-search --evidence-verify` 或直接调用 `@qiuxu/memex-core/engine`（`AgentMemory`）。这四态运行期结论亦独立于 R0 研究工作流六阶段生命周期（`source_candidate`、`environment_qualified`、`workflow_accepted`、`frozen`、`dispatched`、`scored`）。
- **零 LLM 冷层压缩与配额回收**：80% 热容量预警后可无损转入 `cold/` 层或执行有界分批摘要。

## 安装指南（DeepSeek Harness `0.2.1-rc.3`）

本分支已在仓库根目录直接声明 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }` 并跟踪预构建的 `packages/memex/modules/`，支持 **仓库根目录直接挂载** 或 **`packages/memex` 子目录挂载**。

### 方式一：本地检出挂载（推荐）

```bash
git clone --branch dsh-plugin https://github.com/QiuXu-Tech/memex.git
cd memex
# 预构建模块已随分支内置；如需重新从源码生成并校验：
node scripts/build-bundle.mjs && node scripts/check-bundle.mjs
```

在你的 DSH Profile 插件管理器中注册以下任一绝对路径（两者等价）：

```text
/absolute/path/to/memex
```
或
```text
/absolute/path/to/memex/packages/memex
```

### 方式二：Git 分支引用

在支持 Git 分支安装器的 DSH 插件工具或索引站（如 `dsh.so`）中直接指向本分支：

```text
github:QiuXu-Tech/memex#dsh-plugin
```

## 挂载的 8 个 Cordis 插件行（`cordis.patch.yml`）

| Row ID | 模块导出 | 职责 |
|---|---|---|
| `memory` | `@qiuxu/memex/local` | 存储后端（提供 `ctx.memory`，默认目录 `$DSH_HOME/memories`） |
| `memory-checkpoint` | `@qiuxu/memex/checkpoint` | 归档回执、目录注入、`timeline-exact` 窗口物化与 80% 容量提醒 |
| `memory-tools` | `@qiuxu/memex/tools` | 4 个核心记忆工具 + 6 个可选维护工具（`advancedTools: true`）与提示词手册 |
| `memory-evict` | `@qiuxu/memex/evict` | L1 → L2/L3 原文淘汰策略与敏感片段分流 |
| `memory-compress` | `@qiuxu/memex/compress` | 无损冷层压缩（`cold`）与有界摘要压缩（`digest`） |
| `memory-api` | `@qiuxu/memex/api` | 9 个宿主鉴权的 `/api/memory.*` HTTP 路由 |
| `memory-ui` | `@qiuxu/memex/ui` | Web 记忆面板与输入框上下文环桥接 |
| `memory-commands` | `@qiuxu/memex/commands` | `/memory on|status|compress|restore|gc|search|…` 指令 |

> **客户端 UI 加载器兼容提示**：部分本地 DSH 构建要求前端插件行的包名与根 manifest 严格同名。若 `@qiuxu/memex/ui` 子路径在你的本地 DSH 版本中未渲染面板图标，可在 Profile Patch 中将该行覆写为文件 URL：
> ```yaml
> - id: memory-ui
>   name: 'file:///absolute/path/to/memex/packages/memex/modules/memory-ui/index.js'
>   config: {}
> ```

## 上游同步策略与版本验证回执

本分支仅维护薄适配壳，核心逻辑单向从 `main` 前向合并同步（严禁对已发布历史使用 `--amend` 或 `--force`），详见 [SYNC_POLICY.md](SYNC_POLICY.md)、[`v0.67.0-rc` 发布说明](docs/releases/v0.67.0.md) 与 [`v0.67.0-validation.json`](docs/releases/v0.67.0-validation.json)。

## License

[MIT](LICENSE) © QiuXu-Tech. Not affiliated with or endorsed by DeepSeek.
