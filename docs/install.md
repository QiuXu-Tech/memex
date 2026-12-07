---
title: Install guide
layout: default
---

# Local source installation

Memex is installed from a local checkout; it is not published to npm. Use Node.js 24+ and npm with a POSIX shell. Automated source installation and MCP protocol round-trips are verified on Linux with Node.js 24+; native Windows compatibility, interactive desktop/CLI approval UIs, and unverified Node.js versions are not certified by that check.

> **DeepSeek Harness (DSH) plugin users:** DSH Cordis bundle packaging and profile registration live on the dedicated [`dsh-plugin`](https://github.com/QiuXu-Tech/memex/tree/dsh-plugin) branch (`git checkout dsh-plugin`).

## 1. Clone a pinned release or development checkout

For reproducible production use, clone the latest published release tag (currently `v0.67.0`). Use `main` only when testing active development commits prior to the next tagged release:

```bash
# Latest published stable tag:
git clone --branch v0.67.0 https://github.com/QiuXu-Tech/memex.git
cd memex
npm run bootstrap              # creates node_modules/@qiuxu/* links to this checkout's packages

# Development branch (includes unreleased changes):
# git clone https://github.com/QiuXu-Tech/memex.git
```

`bootstrap` is repeatable and links the core (`@qiuxu/memex-core`), stdio MCP server (`@qiuxu/memex-mcp`), Claude Code and Codex adapters, and sibling workspace packages. It does not download registry dependencies or call a model. Source entry points do not need a provider key, a generated host bundle, or `test/register.mjs`.

Keep this checkout at its installed path: generated client configurations contain absolute Node and entry paths. If you relocate the checkout directory, run `npm run bootstrap` in the new location and re-run the adapter `init` command; managed entries update the executable/server paths while preserving your existing evidence flags, custom environment variables, and extra valid MCP options.

## 2. Configure your agent client

Choose one or more integrations backed by the same local store (`$MEMEX_HOME`, default `~/.memex`). Both `memex-claude` and `memex-codex` default `--evidence-search` and `--evidence-verify` to off on initial setup, preserve existing managed values when re-run without those flags, and accept `--[no-]evidence-search` and `--[no-]evidence-verify` to toggle them explicitly:

- **[Claude Code](integrations/claude-code.md)**:
  ```bash
  node packages/memex-claude/bin/cli.mjs init --project /absolute/path/to/project --model claude-sonnet-5-5
  # Optional evidence retrieval & four-state verification:
  # node packages/memex-claude/bin/cli.mjs init --project /absolute/path/to/project --evidence-search --evidence-verify
  ```
- **[OpenAI Codex](integrations/codex.md)**:
  ```bash
  node packages/memex-codex/bin/cli.mjs init --project /absolute/path/to/project --model gpt-6.1-sol --write-config
  # Optional evidence retrieval & four-state verification:
  # node packages/memex-codex/bin/cli.mjs init --project /absolute/path/to/project --write-config --evidence-search --evidence-verify
  ```
- **[Generic stdio MCP client](integrations/mcp.md)** (Gemini CLI, Cursor, Cline, Windsurf, Zed, …):
  ```bash
  node packages/memex-mcp/bin/server.mjs --root ~/.memex --model deepseek-flash --levels l3
  ```
  Pass `--evidence-search` to enable adaptive source/anchor-aware evidence retrieval, and `--evidence-verify` to attach opt-in four-state rule-based evidence verification (`supported` / `ambiguous` / `insufficient` / `stale`) to `memory_search` responses.
  For a point-in-time check, enable full verification and set `asOf` to an ISO 8601 timestamp with an explicit timezone (`Z` or `±HH:MM`). Search limits candidates to visible records with a recorded observation at or before that cutoff. Verification reads the original, uses the same cutoff for expiry, and reports the normalized UTC time. `includeExpired` can show expired candidates for inspection; those candidates cannot support the cutoff verdict. The archive's current workspace, session, and supersession rules still apply.

## 3. Verify local installation

From the repository root, run the installation and adapter configuration regressions without a test loader:

```bash
node --test test/audit-install.mjs test/adapter-evidence-config.mjs
```

These checks start from clean source copies without `node_modules`, run `npm run bootstrap`, verify exact package/server/adapter version alignment, test `--[no-]evidence-search` and `--[no-]evidence-verify` round-trips, test directory relocation, and launch real stdio MCP child processes from the generated `.mcp.json` and `config.toml` entries without provider credentials.
