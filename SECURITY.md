# Security policy

## Reporting a vulnerability

Please **do not open a public issue** for security problems. Use GitHub's private vulnerability reporting:

1. Open the repository's **Security** tab → **Report a vulnerability** (or <https://github.com/QiuXu-Tech/memex/security/advisories/new>).
2. Include: affected version/commit, host/adapter and Node.js versions, a minimal reproduction, and the impact you expect.
3. Never include real archived transcripts, credentials, or personal data in a report — reproduce with synthetic fixtures under `/tmp`.

We aim to acknowledge reports within 5 business days and to publish an advisory with the fix. Supported versions: the latest published Memex release (`0.66.0`, plus the `0.67.0` release candidate branch on `main`).

## Scope notes

- Memex stores records locally under `$MEMEX_HOME` (default `~/.memex`, overridable via `--root`; DSH host bundles on `dsh-plugin` may configure `$DSH_HOME/memories` when not overridden by `MEMEX_HOME`) and makes no network calls or telemetry of its own beyond any model provider configured by your agent host.
- L3 archives are intentionally shared across sessions in the same workspace directory (`cwd`); treat enabling L3 as a data-sharing decision. Sensitive-looking spans are routed into the session-private L2 pool when available (or skipped when only L3 is enabled), but built-in secret heuristics are a guardrail, not a DLP system. Also note that `l2`/`l3` are logical tool-level storage scopes within one store root, not operating-system user isolation boundaries.
- Backup files (`scripts/memory-backup.mjs`) contain raw conversation and tool-output data; protect them with `0600`/`0700` permissions like source transcripts.
- The `memory_search` / `memory_open` tools expose archived content to the model as **data**, and the memory manual instructs the model to treat it as such. Prompt injection via archived content remains a general LLM risk.
