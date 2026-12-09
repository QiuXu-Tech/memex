---
title: Claude Code
layout: default
---

# Claude Code

First complete the [local source installation](../install.md): use Node.js 24+ and npm on a POSIX shell, then run `npm run bootstrap` from the checkout root. A DSH bundle build is optional for this adapter and does not replace bootstrap. Run the following from that checkout, replacing the project path with the project you intend to configure:

```bash
node packages/memex-claude/bin/cli.mjs init --project /absolute/path/to/project --model claude-sonnet-5-5
# Enable optional evidence retrieval, four-state verification, and Extra-Context tools:
# node packages/memex-claude/bin/cli.mjs init --project /absolute/path/to/project --evidence-search --evidence-verify --context-tools
# Disable previously enabled verification while keeping other managed settings:
# node packages/memex-claude/bin/cli.mjs init --project /absolute/path/to/project --no-evidence-verify
```

No provider credential or test loader is needed for initialization or the local MCP server. `--model` selects profile guidance; initialization itself does not invoke that model. Unknown CLI flags fail immediately rather than being ignored, and research-only ablation modes (`--allow-eval-modes`, `--verify-mode`) are not exposed through `memex-claude init`.

The checkout must remain available at the absolute paths written to `.mcp.json` and `.claude/settings.json`. After moving the checkout, run `npm run bootstrap` and rerun `init`: managed `memex` entries update their executable and server paths while preserving unspecified `--evidence-search`, `--evidence-verify`, and `--context-tools` choices, custom `env` maps, and extra valid MCP server options such as `--all-tools`. Use an explicit `--root /absolute/path/to/store` for an isolated store; otherwise the default is `~/.memex` (or `$MEMEX_HOME`).

`init` is idempotent and writes three things in the project:

| File | What it does |
|---|---|
| `.mcp.json` | registers `memex` MCP server (`memory_search`, `memory_open`, `memory_write`, `memory_set_status` and `memory://catalog`; optional `--context-tools` adds `memory_materialize` and `memory_sync`; preserves custom `env` and extra flags like `--all-tools`) |
| `.claude/settings.json` | merges `SessionStart`, `UserPromptSubmit`, `PreCompact`, `Stop`, `SessionEnd` hooks (keeps your existing hooks) |
| `CLAUDE.md` | appends a model-tailored memory manual in a `<!-- memex:start -->…<!-- memex:end -->` section |

## How the hooks behave

- **SessionStart** — registers an active workspace client-session lease (mode `0600`) when L2 is enabled and injects a short availability notice (no-op when the store is empty); use `memory_search` or `memory_materialize` when earlier context is needed.
- **UserPromptSubmit** — refreshes the active session lease, searches the visible levels with the user's prompt, and injects a `<memory-recall>` block when there are hits (cheap: one search, no LLM).
- **PreCompact** — copies the raw transcript into one or more untrusted L2 records keyed to the actual Claude client session (including part numbers and SHA-256) and, for JSONL or role-structured transcripts, parses canonical `context_events`, extracts continuity cards (active user constraints, rejected options, verified execution receipts, and unverified hypotheses/plans), and records an explicit compaction boundary ledger noting any unarchived items. With L2 disabled or no client session id, the hook skips this copy and leaves the original transcript in place. PreCompact does not inject context.
- **Stop** — automatically stores the assistant’s completed response as an untrusted episode (minimum 32 characters), without another model call. Repeated identical responses in the same session are deduplicated, and generic refusal-only replies are skipped. High-confidence credential patterns are skipped; this is not a complete sensitive-data detector. The record follows the enabled L2/L3 scope, so L3 makes it visible to later sessions in the same workspace.
- **SessionEnd** — removes the client session's active workspace lease and exits cleanly.

Auto-recall excludes Stop records from the current Claude client session to avoid repeating text already in context; they remain available through explicit memory search. An explicit `--session` selects the L2 namespace and therefore makes that namespace visible to any client using the same id. Raw PreCompact transcripts still use the actual client session rather than that override. Later sessions receive bounded summary previews and can open records visible to them. Re-run `memex-claude init` to update an existing installation.

MCP `memory_write` records are marked untrusted because an agent's assertion is not verification. Search previews and opened records show that label; check consequential claims against current evidence. Existing records are not relabeled, and the label itself does not determine whether a claim is true.

Hooks never break a session: failures are logged to stderr and the exit code stays 0.

## Recommended settings

- Use `--levels l2,l3` for both session-private and project-shared memory, or `l3` for shared project memory only. Add `--context-tools` when you want post-compaction `memory_materialize` recovery windows and multi-conversation `memory_sync` coordination.
- Set `--model` to the model you actually run (e.g. `claude-sonnet-5-5`, `claude-opus-5-5`) so budgets/manual match the family. The dedicated 5.5 profiles use the current 2.6 chars/token estimate and Opus/Sonnet-specific budgets; older ids keep the base `claude` profile.
- Restart Claude Code after `init` so the MCP server and hooks load (check `/mcp`).
- Project-scoped `.mcp.json` servers require a **one-time approval**: `claude mcp list` shows `memex … Pending approval (run claude to approve)` until you run `claude` in the project and approve it. This is Claude Code's security gate, not a config error.
- Without `--session`, hooks register the active client session lease for the workspace. When **exactly one** active Claude session exists in that workspace, `memex-mcp --agent claude-code` bridges automatically to that session's L2 records (including `PreCompact` captures); when zero or two or more concurrent Claude sessions are active in the same workspace, `memex-mcp` falls back to an isolated private session id so concurrent private sessions never cross-read. Use L3 (`memory_sync` or `scope: "workspace"`) for context intended to be shared across concurrent conversations.
- Project initialization pins hook and MCP workspace identity to the same project directory, including when a hook runs in a subdirectory. For `--user`, hooks prefer `CLAUDE_PROJECT_DIR` and otherwise use the hook payload; the MCP process workspace must agree. User-level MCP registration is in `~/.claude.json` and its manual is in `~/.claude/CLAUDE.md`.
- The [Claude Code memory documentation](https://code.claude.com/docs/en/memory) describes the user manual location; the [hooks reference](https://code.claude.com/docs/en/hooks) describes `CLAUDE_PROJECT_DIR`.
- Existing malformed JSON configurations or non-managed `mcpServers.memex` entries cause `init` to stop before changing its files. Co-located non-Memex hooks and existing configuration symlinks are retained. Each file replacement is atomic, but the three files are not a single transaction.

## Manual workflows

The credential-free installation and adapter regressions run via `node --test test/audit-install.mjs test/adapter-evidence-config.mjs` from the checkout root. They start MCP from the generated `.mcp.json` in a new process and verify persistence and evidence flag toggles after restart, without replacing interactive client approval checks.

Ask Claude to "remember this" (it calls `memory_write`), or run:

```bash
node packages/memex-claude/bin/cli.mjs status
node packages/memex-claude/bin/cli.mjs print-manual --model claude-sonnet-5-5
```

The shared core means memory written through Claude Code is visible to Codex, generic MCP clients, and the DSH plugin when they use the same root (default `~/.memex` or `$MEMEX_HOME`).
