---
title: Generic MCP clients
layout: default
---

# Generic MCP clients

The MCP server is dependency-free stdio JSON-RPC 2.0; if a client supports MCP tools it works.

```bash
# Once per source checkout, from the repository root (no network dependencies):
npm run bootstrap
node packages/memex-mcp/bin/server.mjs \
  --root ~/.memex --model deepseek-flash --agent <agent-name> --levels l3
```

Options: `--root DIR`, `--levels l2,l3`, `--model ID`, `--agent NAME`, `--session ID`, `--cwd DIR`, `--capacity N`, `--session-capacity N`, `--all-tools`, `--[no-]context-tools`, `--[no-]evidence-search`, `--[no-]evidence-verify`, `--max-outstanding N`, `--queue-limit N`, `--request-deadline-ms MS`, `--stage-timing`. Unknown CLI flags exit non-zero. Research ablation flags (`--allow-eval-modes`, `--verify-mode`) are reserved for offline evaluation harnesses and remain disabled by default. stdout is protocol-only; diagnostics go to stderr.

## Tools

By default, discovery (`tools/list`) advertises four tools: `memory_search`, `memory_open`, `memory_write`, and `memory_set_status`. The status tool is included so an agent can mark a replaced record `superseded`. Add `--all-tools` to advertise the six maintenance and inspection tools: `memory_grep`, `memory_index`, `memory_list`, `memory_forget`, `memory_restore`, and `memory_compress`. Existing direct JSON-RPC calls to those names still work, but a client normally discovers only the advertised set.

Add `--context-tools` to opt into the Extra-Context assembly and multi-conversation coordination tools:
- `memory_materialize` (read-only): assembles a token-budgeted recovery window across visible L2/L3 pages and archived canonical `context_events`, preserving pinned user constraints/rejected options, surfacing both sides of unresolved conflicts, flagging execution receipts stale against the current worktree (`cwd` file SHA-256 digests and optional `headCommit`), and reporting unarchived compaction gaps.
- `memory_sync`: coordinates project-shared (`L3`) context across parallel conversations via incremental `sinceRevision` delta feeds (`mode: "delta"`), optimistic `topicKey` updates with concurrent divergence & cross-topic module overlap detection (`mode: "publish"`), multi-branch conflict reconciliation (`mode: "resolve"`), atomic exclusive `handoff_blocker` pickup (`mode: "claim"`), and guarded `L2 -> L3` promotion (`mode: "promote"`).

Plus a `memory://catalog` resource and model-tailored `instructions` on `initialize`.

For a focused query, `memory_search` accepts `openTop: true` to include up to 2,000 characters from the first hit. Verify its relevance and use `memory_open` with `nextCharOffset` to continue a truncated preview.

## Evidence retrieval and optional four-state verification

- `--evidence-search` enables adaptive source-scoped and anchor-aware evidence retrieval (choosing between `source_first` and `fts_first` plans within visible workspace/session bounds).
- `--evidence-verify` (or per-call `verifyEvidence: true` on `memory_search`) attaches bounded rule-based verification diagnostics (`status`: `supported` | `ambiguous` | `insufficient` | `stale`; `accepted`, `acceptedIds`, `returnedAcceptedIds`, `retrievedCandidateIds`, `rescuedIds`, `evaluatedAt`, `verificationLevel`, and `coverage`). Verification enforces a per-request read ceiling (32 unique bodies / 8 MiB logical evidence bytes) without truncating `verifyEvidence: false` candidate retrieval.

`memory_write` accepts an optional `evidence` object and optional epistemic grounding fields (`epistemicStatus`, `constraintKind`, `receipt`), for example:

```json
{"kind":"decision","title":"Deployment target","body":"Use staging","evidence":{"source":"deploy.yml","version":"git-commit-id","observedAt":"2026-11-02T00:00:00Z","validUntil":"2026-12-02T00:00:00Z"}}
```

`source` is required when `evidence` is supplied; the remaining fields are optional. Times use canonical UTC ISO timestamps. Search accepts exact `source` plus `version` filters (a `version` filter requires `source`) and optional `asOf` UTC timestamp evaluation. `includeExpired: true` permits historical records to appear in `hits`, while expired, revoked, or unresolved-conflict records are never accepted as currently `supported`.

## Client config examples

**Gemini CLI** (`~/.gemini/settings.json`):

```json
{ "mcpServers": { "memex": { "command": "node", "args": ["/path/to/server.mjs", "--root", "/Users/you/.memex", "--model", "gemini-2.5-pro", "--levels", "l3"] } } }
```

**Cursor** (`.cursor/mcp.json`):

```json
{ "mcpServers": { "memex": { "command": "node", "args": ["/path/to/server.mjs", "--root", "/Users/you/.memex", "--levels", "l3"] } } }
```

**Cline / Windsurf / Zed** — same `mcpServers` command/args shape; use the model id you run so the profile (budgets, injection format, manual) matches.

## Sharing one store

All agents can share `~/.memex` (or `$MEMEX_HOME`). Use a unique `--session ID` for an L2 namespace that must persist across processes; without an explicit id or session environment variable, each MCP server uses a fresh random id (except for `--agent claude-code` with L2 enabled, which bridges to the active Claude client session only when a single unambiguous session lease exists for that workspace). Reusing an id shares that L2 namespace. Workspace keys are derived from `--cwd`, so a project opened by Claude Code and Codex sees the same L3 records when their workspace paths agree.
