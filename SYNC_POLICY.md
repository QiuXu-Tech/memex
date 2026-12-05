# `dsh-plugin` 单向同步维护规范（One-Way Sync Policy）

1. **职责边界**：
   - `main` 分支是 Memex 的唯一研发主线（`@qiuxu/memex-core`、`@qiuxu/memex-mcp`、Claude Code / Codex 适配器、评测协议与基准测试），保持 Agent 无关且不暴露 DSH 顶层包装。
   - `dsh-plugin` 分支仅承载面向 DeepSeek Harness（`>=0.2.1-rc.3 <0.2.2`）的薄适配壳：根目录 `package.json`（声明 `dsh.bundle` 与子路径导出）、`cordis.patch.yml`、`index.js`、`icon.svg`、`locale/` 以及预构建的 `packages/memex/modules/` 与内部 `@qiuxu/*` 符号链接。

2. **标准单向同步流程（`main` → `dsh-plugin`）**：
   每次 `main` 发布新版本（如 `v0.67.0`）或合入核心检索/证据核验修复后，按以下四步同步至 `dsh-plugin`，禁止将 `dsh-plugin` 反向合并回 `main`：

   ```bash
   git checkout dsh-plugin
   git merge main -m "chore(dsh-plugin): sync upstream main"
   node scripts/build-bundle.mjs
   node scripts/check-bundle.mjs && npm test
   git add packages/memex/modules packages/memex/node_modules cordis.patch.yml index.js icon.svg locale
   git commit --amend --no-edit || git commit -m "build(dsh-plugin): refresh prebuilt DSH runtime modules"
   ```

3. **冲突处理准则**：
   - `README.md`、`package.json`、`.gitignore`、`scripts/build-bundle.mjs`、`scripts/check-bundle.mjs` 以 `dsh-plugin` 的根级 Bundle 声明为准（若版本号升级，同步更新根 `package.json` 与 `packages/memex/package.json` 的 `version` 字段）。
   - `packages/memex-*`、`test/`、`docs/research/` 一律以 `main` 上游实现为准。
