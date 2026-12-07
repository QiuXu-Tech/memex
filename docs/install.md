---
title: Install guide
layout: default
---

# Local source installation

Memex is installed from a local checkout; it is not published to npm. Use Node.js 24+ and npm with a POSIX shell. The v0.66.0 installation regression is exercised with Node.js 24+ on Linux; it does not establish native Windows compatibility, live client UI acceptance, or every Node.js minor version.

> **DeepSeek Harness (DSH) plugin users:** DSH Cordis bundle packaging and profile registration live on the dedicated [`dsh-plugin`](https://github.com/QiuXu-Tech/memex/tree/dsh-plugin) branch (`git checkout dsh-plugin`).

## 1. Link the source packages

```bash
git clone https://github.com/QiuXu-Tech/memex.git
cd memex
npm run bootstrap              # creates node_modules/@qiuxu/* links to this checkout's packages
```

`bootstrap` is repeatable and links the core (`@qiuxu/memex-core`), stdio MCP server (`@qiuxu/memex-mcp`), Claude Code and Codex adapters, and sibling workspace packages. It does not download registry dependencies or call a model. Source entry points do not need a provider key, a generated host bundle, or `test/register.mjs`.

Keep this checkout at its installed path: generated client configurations contain absolute Node and entry paths. If you move it, regenerate or update the client configuration and inspect any existing Memex entry retained by the adapter.

## 2. Configure your agent client

Choose one or more integrations backed by the same local store (`$MEMEX_HOME`, default `~/.memex`):

- **[Claude Code](integrations/claude-code.md)**:
  ```bash
  node packages/memex-claude/bin/cli.mjs init --project /absolute/path/to/project --model claude-sonnet-5-5
  ```
- **[OpenAI Codex](integrations/codex.md)**:
  ```bash
  node packages/memex-codex/bin/cli.mjs init --project /absolute/path/to/project --model gpt-6.1-sol --write-config
  ```
- **[Generic stdio MCP client](integrations/mcp.md)** (Gemini CLI, Cursor, Cline, Windsurf, Zed, …):
  ```bash
  node packages/memex-mcp/bin/server.mjs --root ~/.memex --model deepseek-flash --levels l3
  ```
  Pass `--evidence-verify` (optional `--verify-mode c2_full_verification`) to attach opt-in four-state evidence verification (`supported` / `ambiguous` / `insufficient` / `stale`) to `memory_search` responses.
  For a point-in-time check, enable full verification and set `asOf` to an ISO 8601 timestamp with an explicit timezone. Search limits candidates to visible records with a recorded observation at or before that cutoff. Verification reads the original, uses the same cutoff for expiry, and reports the normalized UTC time. `includeExpired` can show expired candidates for inspection. Those candidates cannot support the cutoff verdict. The archive's current workspace, session, and supersession rules still apply. A historical permission or continuous state claim requires its own source evidence.

## 3. Verify local installation

From the repository root, run the installation regression without a test loader:

```bash
node --test test/audit-install.mjs
```

It starts from a separate source copy with no `node_modules`, runs `npm run bootstrap`, initializes adapters under empty temporary user directories with provider credentials absent, and launches fresh MCP processes from the generated Claude JSON and Codex TOML entries. It verifies `initialize`, `tools/list`, `memory_write`, `memory_search`, `memory_open`, `memory_set_status`, and restart persistence, plus preservation of unrelated configuration and manual content. All projects and records are synthetic; it makes no model API calls.
