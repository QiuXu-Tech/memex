# `dsh-plugin` 单向同步维护规范（One-Way Forward-Only Sync Policy）

1. **职责与功能边界（`D04`）**：
   - `main` 分支是 Memex 的唯一研发主线（`@qiuxu/memex-core`、`@qiuxu/memex-mcp`、Claude Code / Codex 适配器、评测协议与基准测试），保持 Agent 无关且不暴露 DSH 顶层包装。
   - `dsh-plugin` 分支仅承载面向 DeepSeek Harness（`>=0.2.1-rc.3 <0.2.2`）的薄适配壳：根目录 `package.json`（声明 `dsh.bundle` 与子路径导出）、`cordis.patch.yml`、`index.js`、`icon.svg`、`locale/` 以及预构建的 `packages/memex/modules/` 与内部 `@qiuxu/*` 符号链接。
   - **证据核验边界声明**：当前 `dsh-plugin` 上的 DSH Cordis 原生工具封装（`@qiuxu/memex/tools`）尚未透传 `verifyEvidence`；如需四态规则核验（`supported` / `ambiguous` / `insufficient` / `stale`），请使用 `@qiuxu/memex-mcp --evidence-search --evidence-verify` 或直接调用 `@qiuxu/memex-core/engine`（`AgentMemory`）。

2. **标准单向前向合并流程（`main` → `dsh-plugin`，严禁重写已发布历史）**：
   每次 `main` 推进候选版本或正式版本后，必须采用**纯前向追加提交（Forward-Only）**同步至 `dsh-plugin`；**严禁在已推送的远端分支历史中使用 `git commit --amend`、`git rebase` 或 `git push --force`**，且严禁将 `dsh-plugin` 反向合并回 `main`：

   ```bash
   git checkout dsh-plugin
   git merge --no-ff main -m "chore(dsh-plugin): forward-merge upstream main <upstream-sha>"
   node scripts/build-bundle.mjs
   node scripts/check-bundle.mjs && npm test
   git add packages/memex/modules packages/memex/node_modules cordis.patch.yml index.js icon.svg locale
   git diff --cached --quiet || git commit -m "build(dsh-plugin): refresh prebuilt DSH runtime modules"
   ```

3. **冲突处理准则**：
   - `README.md`、`package.json`、`.gitignore`、`scripts/build-bundle.mjs`、`scripts/check-bundle.mjs` 保留 `dsh-plugin` 根级 Bundle 声明，同时将根 `package.json` 与 `packages/*/package.json` 的 `version` 字段与上游 `main` 保持严格一致。
   - `packages/memex-*`、`test/`、`docs/releases/`、`docs/research/` 一律以 `main` 上游实现为准。

4. **最近一次上游同步锚点记录**：
   - 上游分支：`main`（`v0.67.0` 正式版，`release_status = "passed_scoped_v0.67.0"`）
   - 同步上游 Commit：`11e6a7a20cafdbc3d88006a4809750c9b007f1d3`（Tag：`v0.67.0`）
   - 冻结运行时核心提交（`C67`）：`1b4d7b55519451f768df15b10abb0d6919f037f7`（源码包摘要 `memex-runtime-sha256-v1`：`d10514647a8c19d31fb8fa21f80b056db0383afb18a2262a11793ed23d48e7cb`）
