---
title: OpenAI Codex
layout: default
---

# OpenAI Codex

First complete the [local source installation](../install.md): use Node.js 24+ and npm on a POSIX shell, then run `npm run bootstrap` from the checkout root. A DSH bundle build does not replace that linking step. Run the following from the checkout, choosing the project to receive the manual:

```bash
node packages/memex-codex/bin/cli.mjs init --project /absolute/path/to/project --model gpt-6.1-sol --write-config
# Enable optional evidence retrieval, four-state verification, and Extra-Context tools:
# node packages/memex-codex/bin/cli.mjs init --project /absolute/path/to/project --write-config --evidence-search --evidence-verify --context-tools
# Print the TOML snippet without modifying config.toml:
# node packages/memex-codex/bin/cli.mjs config --evidence-search --evidence-verify --context-tools
# Capture a Codex rollout JSONL checkpoint into canonical context_events + continuity cards:
# node packages/memex-codex/bin/cli.mjs checkpoint --project /absolute/path/to/project --session codex-s1 --transcript /path/to/rollout.jsonl
```

Initialization and the local MCP server require no provider credential or test loader. `--model` chooses profile guidance; setup makes no model API call. Unknown CLI flags fail with a non-zero exit code, and research-only ablation modes (`--allow-eval-modes`, `--verify-mode`) are not accepted by `memex-codex`. `--write-config` updates the active Codex configuration directory (`CODEX_HOME` when set, otherwise `~/.codex`); without it, `init` writes the project manual and prints a configuration snippet. Use `--root /absolute/path/to/store` to isolate records from the default `~/.memex`.

Verify the local installation and TOML update contracts with `node --test test/audit-install.mjs test/adapter-evidence-config.mjs` from the checkout root. The tests run the generated configuration's command and arguments in fresh MCP child processes without provider keys, verify `--[no-]evidence-search`, `--[no-]evidence-verify`, and `--[no-]context-tools` toggles, and test source checkout relocation; interactive Codex CLI startup and permission prompts remain separate checks.

The standard Memex Codex integration has two parts:

1. **MCP server** for tools. `--write-config` appends or minimally updates `[mcp_servers.memex]` in `~/.codex/config.toml`:

   ```toml
   [mcp_servers.memex]
   command = "/path/to/node"
   args = ["/path/to/packages/memex-mcp/bin/server.mjs", "--root", "/Users/you/.memex", "--agent", "codex", "--model", "gpt-6.1-sol", "--levels", "l3"]
   ```

   Equivalent one-liner: `codex mcp add memex -- node <server.mjs> --root ~/.memex --agent codex --model gpt-6.1-sol --levels l3`

2. **AGENTS.md** manual in the project: tells Codex when to search/open/write memory, with the profile-tuned budget guidance.

## Managed vs. custom TOML entries

When `~/.codex/config.toml` already contains a standard unquoted `[mcp_servers.memex]` section pointing `node` at `memex-mcp/bin/server.mjs`, re-running `init --write-config` updates only the `command` and `args` lines in place:
- Unspecified `--evidence-search`, `--evidence-verify`, and `--context-tools` flags preserve their existing values; pass `--no-evidence-search`, `--no-evidence-verify`, or `--no-context-tools` to turn them off.
- Extra valid MCP options (such as `--all-tools` or `--capacity`), user comments, extra keys inside `[mcp_servers.memex]`, subtables such as `[mcp_servers.memex.env]`, and unrelated `[mcp_servers.*]` tables are preserved verbatim.
- A timestamped backup (`config.toml.memex-*.bak`) is created only when `config.toml` actually changes; idempotent re-runs write no extra backup.
- If `config.toml` defines `memex` using a custom wrapper command, quoted header (`[mcp_servers."memex"]`), inline table (`memex = { ... }`), or array-of-tables (`[[mcp_servers.memex]]`), `init --write-config` leaves `config.toml` untouched and prints a snippet for manual review.

The generated global configuration omits a fixed `--cwd`: the MCP server uses its own working directory to select the L3 workspace. A `--cwd` argument or a fixed `mcp_servers.memex.cwd` still pins the server to that directory. This is logical tool-level scoping within a shared local store, not an operating-system security boundary between users or processes with access to the store.

L2 uses a fresh session ID for each MCP server process unless `--session`, `MEMEX_SESSION` or `DSH_MEMORY_SESSION` supplies one. This prevents separate default processes from sharing L2, but a restarted server cannot reopen that L2 session without the same explicit ID. Use a distinct ID for each real session (and pass the same `--session ID` to `memex-codex checkpoint --transcript FILE` when archiving rollout JSONL before compaction). L3 remains shared across sessions in the same workspace.

`memory_open` pages by line using `offset` and `limit`. If a selected line window exceeds `maxChars`, repeat the same line window with the returned `nextCharOffset` as `charOffset` to continue. Read-only MCP tools advertise their behavior; write or destructive calls remain subject to the client's approval policy.

For a specific query where the first result is likely to be relevant, MCP `memory_search` accepts `openTop: true` and includes a preview of up to 2,000 characters from that record in the search response. If the preview is truncated, continue with `memory_open` and the returned `nextCharOffset`.

The default MCP interface advertises `memory_search`, `memory_open`, `memory_write`, and `memory_set_status`. Add `--all-tools` to the server arguments to advertise `memory_grep`, `memory_index`, `memory_list`, `memory_forget`, `memory_restore`, and `memory_compress`. Add `--context-tools` to advertise `memory_materialize` and `memory_sync`.

To discover a matching captured source event in a returned record, request `memory_search` with `sourceEvents: true`. For up to the first eight visible hits that have matching captured events, Memex returns an `id`, `eventIndex` and `charOffset` locator usable with `memory_open`.
