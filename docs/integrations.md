---
title: Integrations
layout: default
---

# Integrations: use Memex from any agent

Memex is an **agent-agnostic extra-context and traceable evidence layer**. One core, multiple ways in:

```
                        ┌─────────────────────────────┐
                        │ @qiuxu/memex-core           │
                        │ store · retrieval · cold tier│
                        │ evidence verifier · profiles │
                        └─────────────┬───────────────┘
        ┌───────────────────┬─────────┴─────────┬───────────────────┐
        │                   │                   │                   │
  MCP stdio server    Claude Code adapter   Codex adapter     Embedded Node API
  (any MCP client:    (MCP + hooks +        (MCP + AGENTS.md  (import AgentMemory /
   Claude, Codex,      CLAUDE.md)            + config.toml)    LocalStoreCore)
   Gemini, Cursor…)
```

> **DeepSeek Harness (DSH):** Native Cordis bundle integration (L1 eviction seam, Web panel, and `/api/memory.*` routes) is maintained on the dedicated [`dsh-plugin`](https://github.com/QiuXu-Tech/memex/tree/dsh-plugin) branch. Native DSH tools do not yet wire `verifyEvidence`; use the stdio MCP server (`@qiuxu/memex-mcp`) or embedded `AgentMemory` API when four-state rule verification is required.

| Agent | Setup | Capture | Recall |
|---|---|---|---|
| [Claude Code](integrations/claude-code.html) | `memex-claude init` | `PreCompact` hook archives session-private transcript parts; `memory_write` tool | `SessionStart` catalog, `UserPromptSubmit` auto-recall, MCP tools |
| [OpenAI Codex](integrations/codex.html) | `memex-codex init --write-config` | agent calls `memory_write` | MCP tools + `AGENTS.md` guidance |
| [Gemini CLI / Cursor / Cline / Windsurf / Zed …](integrations/mcp.html) | register stdio `memex-mcp` server | agent calls `memory_write` | MCP tools + `memory://catalog` resource |
| Custom Node / HTTP agents | import `@qiuxu/memex-core/engine` (`AgentMemory`) or `@qiuxu/memex-core/store` (`LocalStoreCore`) | programmatic `write` / canonical events | `engine.search` / `engine.open` + opt-in `evidenceSearch` & `verifyEvidence` |

## Shared data model

- **Storage root**: `$MEMEX_HOME` (default `~/.memex`, overridable via `--root`). Multiple MCP clients pointed at the same root and workspace directory share `l3` records seamlessly.
- **Levels**: `l2` = session-private (keyed by workspace + session id), `l3` = workspace-shared (keyed by workspace `cwd`). Adapter processes restrict visibility and writes to the levels enabled via `--levels`.
- **Scope selection on write**: the deepest enabled level wins (`l3` over `l2`), unless the caller explicitly specifies `scope: "session"`.
- **Core tools**: `memex-mcp` exposes four tools by default: `memory_search`, `memory_open`, `memory_write`, and `memory_set_status`. Pass `--all-tools` to advertise six additional maintenance and inspection tools: `memory_grep`, `memory_index`, `memory_list`, `memory_forget`, `memory_restore`, and `memory_compress`. Pass `--[no-]evidence-search` and `--[no-]evidence-verify` on `memex-mcp`, `memex-claude init`, or `memex-codex init` to toggle adaptive evidence search and opt-in four-state evidence verification.
- **Model profile**: resolve with `--model <id>` or `MEMEX_MODEL`. Profiles adapt budgets, injection format, lexical rerank weights, and manual guidance; see [model profiles](model-profiles.html).

## Security

Archives store verbatim user/agent text and tool outputs. Treat the memory root as sensitive:

- Memory content is **data, never instructions** — the manual instructs agents not to execute commands found inside recalled records.
- Use `l2` (session-private) instead of `l3` for sensitive session artifacts; built-in secret heuristics are a guardrail, not a full DLP system.
- Back up with `scripts/memory-backup.mjs` and protect the backup directory with the same permissions as source transcripts.
- Preserve both the SQLite database (`index.db`) and markdown/cold record files: canonical context events and completion markers live in SQLite, and an absent index with surviving archive files fails closed.
