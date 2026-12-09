#!/usr/bin/env node
/**
 * memex MCP server (stdio, newline-delimited JSON-RPC 2.0).
 *
 * Works with any MCP-capable agent: Claude Code, OpenAI Codex, Gemini CLI,
 * Cursor, Cline, Windsurf, Zed, … It exposes the agent-agnostic memory core as
 * tools, a `memory://catalog` resource and model-tailored instructions.
 *
 *   node bin/server.mjs --root ~/.memex --agent claude-code --model claude-sonnet-4 --levels l2,l3
 *
 * stdout is reserved for protocol messages; diagnostics go to stderr.
 */
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { resolve } from 'node:path'
import { AgentMemory, defaultMemoryRoot } from '@qiuxu/memex-core/engine'
import { resolveUnambiguousClientSession } from '@qiuxu/memex-core/compaction-capture'
import { CONSTRAINT_KINDS, EPISTEMIC_STATUSES } from '@qiuxu/memex-core/epistemic-contract'
import { EVIDENCE_VERIFY_MODES } from '@qiuxu/memex-core/evidence-verifier'
import { buildCatalogInjection, buildMemoryManual } from '@qiuxu/memex-core/manual'
import { RECOMMENDED_PROFILES } from '@qiuxu/memex-core/model-profiles'
import { PROJECT_COORDINATION_ROLES } from '@qiuxu/memex-core/project-coordination'
import { MEMORY_KINDS, MEMORY_STATUSES, memoryEvidenceLabel } from '@qiuxu/memex-core'

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const PROTOCOL = '2024-11-05'

function parsePositiveInt(raw, flagName, allowZero = false) {
  const n = Number(raw)
  if (!Number.isSafeInteger(n) || (allowZero ? n < 0 : n <= 0)) {
    throw new Error(`invalid ${flagName}: expected ${allowZero ? 'non-negative' : 'positive'} integer`)
  }
  return n
}

function parseArgs(argv) {
  const args = {
    root: defaultMemoryRoot(),
    levels: undefined,
    model: '',
    agent: 'mcp-client',
    session: undefined,
    cwd: process.cwd(),
    capacity: undefined,
    sessionCapacity: undefined,
    allTools: false,
    contextTools: false,
    evidenceSearch: false,
    evidenceVerify: false,
    verifyMode: undefined,
    allowEvalModes: false,
    stageTiming: false,
    maxOutstanding: 1,
    queueLimit: 1024,
    requestDeadlineMs: 0,
  }
  for (let index = 2; index < argv.length; index += 1) {
    const token = argv[index]
    const next = () => argv[++index]
    if (token === '--root') args.root = resolve(next())
    else if (token === '--levels') args.levels = next().split(',').map((level) => level.trim()).filter((level) => level === 'l2' || level === 'l3')
    else if (token === '--model') args.model = next()
    else if (token === '--agent') args.agent = next()
    else if (token === '--session') args.session = next()
    else if (token === '--cwd') args.cwd = resolve(next())
    else if (token === '--capacity') args.capacity = Number(next())
    else if (token === '--session-capacity') args.sessionCapacity = Number(next())
    else if (token === '--evidence-search') args.evidenceSearch = true
    else if (token === '--no-evidence-search') args.evidenceSearch = false
    else if (token === '--evidence-verify') args.evidenceVerify = true
    else if (token === '--no-evidence-verify') args.evidenceVerify = false
    else if (token === '--context-tools') args.contextTools = true
    else if (token === '--no-context-tools') args.contextTools = false
    else if (token === '--verify-mode') args.verifyMode = next()
    else if (token === '--allow-eval-modes') args.allowEvalModes = true
    else if (token === '--stage-timing') args.stageTiming = true
    else if (token === '--max-outstanding') args.maxOutstanding = parsePositiveInt(next(), '--max-outstanding')
    else if (token === '--queue-limit') args.queueLimit = parsePositiveInt(next(), '--queue-limit', true)
    else if (token === '--request-deadline-ms') args.requestDeadlineMs = parsePositiveInt(next(), '--request-deadline-ms', true)
    else if (token === '--all-tools') args.allTools = true
    else if (token === '--list-profiles') {
      process.stderr.write(`${RECOMMENDED_PROFILES.mcp.join('\n')}\n`)
      process.exit(0)
    }
    else if (token === '--help' || token === '-h') {
      process.stderr.write('Usage: memex-mcp [--root DIR] [--levels l2,l3] [--model ID] [--agent NAME] [--session ID] [--cwd DIR] [--all-tools] [--[no-]context-tools] [--[no-]evidence-search] [--[no-]evidence-verify] [--verify-mode MODE] [--allow-eval-modes] [--stage-timing] [--max-outstanding N] [--queue-limit N] [--request-deadline-ms MS]\n')
      process.stderr.write(`Recommended --model values: ${RECOMMENDED_PROFILES.mcp.join(', ')}\n`)
      process.exit(0)
    }
    else if (token === '--version' || token === '-v') {
      process.stdout.write(`${VERSION}\n`)
      process.exit(0)
    }
    else if (token.startsWith('-')) {
      process.stderr.write(`memex-mcp: unknown option: ${token}\n`)
      process.exit(2)
    }
  }
  return args
}

const args = parseArgs(process.argv)
const hasExplicitSession = Boolean(args.session || process.env.MEMEX_SESSION || process.env.DSH_MEMORY_SESSION)
const fallbackSessionId = args.session ?? (process.env.MEMEX_SESSION || process.env.DSH_MEMORY_SESSION || `mcp-${randomUUID()}`)
const engine = new AgentMemory({
  root: args.root,
  cwd: args.cwd,
  sessionId: fallbackSessionId,
  levels: args.levels,
  model: args.model,
  agent: args.agent,
  capacityTokens: args.capacity,
  sessionCapacityTokens: args.sessionCapacity,
  allowEvalModes: args.allowEvalModes,
})
const profile = engine.profile

function syncClientSessionBridge() {
  if (hasExplicitSession || args.agent !== 'claude-code' || !engine.scopes.includes('session')) return
  const resolved = resolveUnambiguousClientSession({
    root: engine.root,
    workspaceKey: engine.workspaceKey,
    agent: 'claude-code',
  })
  engine.sessionId = resolved ?? fallbackSessionId
}

process.stderr.write(`memex MCP server ${VERSION} · profile=${profile.id} · root=${engine.root} · levels=${JSON.stringify(engine.levels)}\n`)

const READ_ONLY_TOOLS = new Set(['memory_search', 'memory_open', 'memory_grep', 'memory_index', 'memory_list', 'memory_materialize'])
const DESTRUCTIVE_TOOLS = new Set(['memory_forget', 'memory_set_status'])
const tool = (name, description, inputSchema) => ({
  name, description, inputSchema,
  annotations: { readOnlyHint: READ_ONLY_TOOLS.has(name), destructiveHint: DESTRUCTIVE_TOOLS.has(name), openWorldHint: false },
})

const RECEIPT_SCHEMA = {
  type: 'object',
  description: 'Execution or artifact receipt required when epistemicStatus="verified_receipt".',
  additionalProperties: false,
  properties: {
    toolName: { type: 'string' },
    toolCallId: { type: 'string' },
    exitCode: { type: 'integer' },
    gitCommit: { type: 'string' },
    fileDigests: { type: 'object', additionalProperties: { type: 'string' } },
    allowNonZeroExit: { type: 'boolean' },
  },
}

const TOOLS = [
  tool('memory_search', `Ranked card-level search over archived context (profile: ${profile.label}, top ${profile.maxSearchResults}). Returns ids, titles, bounded summaries and trust labels. For a specific query, openTop can also return a bounded body preview of the first result.`, {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Natural-language question or concrete identifier/topic.' },
      limit: { type: 'integer', minimum: 1, maximum: 20 },
      kind: { type: 'string', enum: MEMORY_KINDS },
      status: { type: 'string', enum: MEMORY_STATUSES },
      source: { type: 'string', description: 'Optional exact evidence source reference.' },
      version: { type: 'string', description: 'Optional exact source version; requires source.' },
      includeExpired: { type: 'boolean', description: 'Include records past their stated validity time for historical inspection.' },
      openTop: { type: 'boolean', description: 'Include up to 2,000 characters from the top-ranked record; use only when the first hit is likely to be relevant.' },
      sourceEvents: { type: 'boolean', description: 'For the first eight visible hits, show a matching original captured event locator usable with memory_open. Archived events can contain unverified claims.' },
      verifyEvidence: { type: 'boolean', description: 'Opt-in: distinguish candidate retrieval from claim-supporting evidence acceptance (supported/ambiguous/insufficient/stale).' },
      asOf: { type: 'string', description: 'Evidence cutoff as an ISO 8601 timestamp with an explicit timezone (UTC Z or ±HH:MM offset). Requires full evidence verification.' },
      ...(args.allowEvalModes ? { verifyMode: { type: 'string', enum: EVIDENCE_VERIFY_MODES, description: 'Research-only ablation mode (requires --allow-eval-modes).' } } : {}),
    },
    required: ['query'],
  }),
  tool('memory_open', 'Read a record by id. Use offset/limit for lines; when nextCharOffset is returned, continue the same window with charOffset. For archived records with captured source events, eventIndex opens one original event as paginated JSON.', {
    type: 'object',
    properties: {
      id: { type: 'string' },
      eventIndex: { type: 'integer', minimum: 1, description: '1-based captured source event within an archive; use charOffset to page its JSON.' },
      offset: { type: 'integer', minimum: 1, description: '1-based first line.' },
      limit: { type: 'integer', minimum: 1, maximum: 400 },
      maxChars: { type: 'integer', minimum: 400, maximum: 240000 },
      charOffset: { type: 'integer', minimum: 0, description: '0-based character offset within the selected line window.' },
    },
    required: ['id'],
  }),
  tool('memory_grep', 'Literal or regex line search across stored record bodies. Useful for identifiers that search ranks late or for cold records.', {
    type: 'object',
    properties: {
      pattern: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      id: { type: 'string', description: 'Restrict the search to one record.' },
    },
    required: ['pattern'],
  }),
  tool('memory_write', 'Persist one durable memory record. Required: kind (decision, fact, procedure, incident, episode, open-thread, artifact), title and body. Include summary and useWhen when useful.', {
    type: 'object',
    additionalProperties: false,
    properties: {
      kind: { type: 'string', enum: MEMORY_KINDS },
      title: { type: 'string' },
      body: { type: 'string' },
      summary: { type: 'string' },
      useWhen: { type: 'string' },
      tags: { type: 'object', additionalProperties: { type: 'array', items: { type: 'string' } } },
      scope: { type: 'string', enum: ['session', 'workspace'] },
      status: { type: 'string', enum: MEMORY_STATUSES },
      evidence: { type: 'object', description: 'An asserted source, version and validity; these are not independently verified.', additionalProperties: false,
        properties: { source: { type: 'string' }, version: { type: 'string' }, observedAt: { type: 'string', description: 'UTC ISO timestamp' }, validUntil: { type: 'string', description: 'UTC ISO timestamp' } }, required: ['source'] },
      epistemicStatus: { type: 'string', enum: EPISTEMIC_STATUSES, description: 'Optional epistemic grounding class (verified_receipt, user_constraint, design_decision, hypothesis_or_plan, observation).' },
      constraintKind: { type: 'string', enum: CONSTRAINT_KINDS, description: 'Optional subtype when epistemicStatus="user_constraint".' },
      receipt: RECEIPT_SCHEMA,
    },
    required: ['kind', 'title', 'body'],
  }),
  tool('memory_index', 'Show the bounded memory catalog and hot/cold capacity accounting for the visible levels.', {
    type: 'object',
    properties: { maxChars: { type: 'integer', minimum: 400, maximum: 20000 } },
  }),
  tool('memory_list', 'List recent memory cards (hot pool) with optional kind/status filters. Use memory_search for ranked lookup instead.', {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: MEMORY_KINDS },
      status: { type: 'string', enum: MEMORY_STATUSES },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
      sort: { type: 'string', enum: ['newest', 'oldest'] },
    },
  }),
  tool('memory_forget', 'Delete one memory record permanently (hot or cold). Use for obsolete or wrongly captured records; prefer memory_set_status for history you may still need.', {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
  }),
  tool('memory_set_status', 'Update a record lifecycle status (active/open/resolved/superseded/pinned). Pinned records always appear in the catalog.', {
    type: 'object',
    properties: { id: { type: 'string' }, status: { type: 'string', enum: MEMORY_STATUSES } },
    required: ['id', 'status'],
  }),
  tool('memory_restore', 'Move a cold record back into the hot prompt pool (回热).', {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
  }),
  tool('memory_compress', 'Lossless cold-tier compression: move the oldest hot records into the verbatim cold archive to free capacity (no LLM). Ask the user first when the runtime requests consent.', {
    type: 'object',
    properties: {
      level: { type: 'string', enum: ['l2', 'l3'] },
      targetRatio: { type: 'number', minimum: 0.05, maximum: 0.95 },
      minAgeMs: { type: 'integer', minimum: 0, description: 'Minimum record age to cold-move (default 1h).' },
    },
  }),
]

const CONTEXT_TOOLS_LIST = [
  tool('memory_materialize', 'Assemble a token-budgeted Extra-Context recovery window after context compaction or before continuing long-horizon build work. Preserves pinned constraints/rejected paths, surfaces both sides of unresolved conflicts, flags receipts stale against the current worktree, and reports unarchived compaction gaps.', {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: 'string', description: 'Current build objective, module path, or question to prioritize.' },
      queryAlternatives: { type: 'array', items: { type: 'string' }, description: 'Optional alternative queries for multi-query fusion.' },
      budgetTokens: { type: 'integer', minimum: 128, maximum: 128000, description: 'Token budget for the materialized window (default 2400).' },
      pageTokenCap: { type: 'integer', minimum: 64, maximum: 32000, description: 'Optional per-page token cap.' },
      variant: { type: 'string', description: 'Optional pager variant (e.g. balanced, recent, query-heavy).' },
      includeCanonicalEvents: { type: 'boolean', description: 'Include archived canonical event pages (default true).' },
      checkWorktree: { type: 'boolean', description: 'Evaluate execution receipt freshness against current worktree files/HEAD (default true).' },
      headCommit: { type: 'string', description: 'Optional current git HEAD commit hash for freshness checking.' },
    },
  }),
  tool('memory_sync', 'Synchronize or publish project-shared (L3) coordination context across multiple conversations working on the same project. Supports incremental sinceRevision delta feeds (mode="delta"), optimistic topicKey publishing with concurrent conflict detection (mode="publish"), and guarded L2 -> L3 promotion (mode="promote").', {
    type: 'object',
    additionalProperties: false,
    properties: {
      mode: { type: 'string', enum: ['delta', 'publish', 'promote', 'resolve', 'claim'], description: 'Operation mode (default "delta").' },
      sinceRevision: { type: 'integer', minimum: 0, description: 'Monotonic L3 workspace revision cursor for mode="delta" (default 0).' },
      afterId: { type: 'string', description: 'Optional tie-breaker record ID paired with sinceRevision for composite (revision, id) pagination in mode="delta".' },
      cursor: {
        anyOf: [
          {
            type: 'object',
            additionalProperties: false,
            properties: {
              revision: { type: 'integer', minimum: 0 },
              afterId: { type: 'string' },
              filterSignature: { type: 'string' },
            },
            required: ['revision'],
          },
          { type: 'string' },
          { type: 'null' },
        ],
        description: 'Composite pagination cursor ({ revision, afterId, filterSignature } or encoded string) returned as nextCursor by a previous mode="delta" call.',
      },
      includeLegacyZeroRevision: { type: 'boolean', description: 'Scan legacy revision=0 records when starting mode="delta" from revision 0.' },
      excludeSelf: { type: 'boolean', description: 'Exclude non-conflicting updates authored by this session in mode="delta".' },
      limit: { type: 'integer', minimum: 1, maximum: 500 },
      projectRole: { type: 'string', enum: PROJECT_COORDINATION_ROLES, description: 'Required for mode="publish" or "promote".' },
      topicKey: { type: 'string', description: 'Logical module/interface key for optimistic supersession and conflict detection (required for interface_contract).' },
      contractVersion: { type: 'string' },
      modulePaths: { type: 'array', items: { type: 'string' } },
      title: { type: 'string' },
      summary: { type: 'string' },
      useWhen: { type: 'string' },
      body: { type: 'string' },
      epistemicStatus: { type: 'string', enum: EPISTEMIC_STATUSES },
      receipt: RECEIPT_SCHEMA,
      supersedes: { type: 'array', items: { type: 'string' }, description: 'Record IDs explicitly superseded by this L3 update.' },
      expectedTopicRevision: { type: 'integer', minimum: 0, description: 'Optional optimistic concurrency revision read before editing.' },
      onConflict: { type: 'string', enum: ['flag', 'reject'], description: 'Concurrent divergence policy: flag both sides (default) or reject write.' },
      sourceRecordId: { type: 'string', description: 'Existing L2 record ID to promote when mode="promote".' },
      resolvesRecordIds: { type: 'array', items: { type: 'string' }, description: 'All active competing L3 record IDs reconciled by mode="resolve".' },
      handoffRecordId: { type: 'string', description: 'Open L3 handoff_blocker record ID to claim exclusively in mode="claim".' },
      claimNote: { type: 'string', description: 'Optional pickup note when claiming a handoff_blocker.' },
    },
  }),
]

const CORE_TOOLS = new Set(['memory_search', 'memory_open', 'memory_write', 'memory_set_status'])
const CONTEXT_TOOL_NAMES = new Set(CONTEXT_TOOLS_LIST.map((t) => t.name))

const RESOURCES = [
  { uri: 'memory://catalog', name: 'Memory catalog', description: 'Bounded catalog of archived memory cards for the visible levels.', mimeType: 'text/markdown' },
]

const ADMISSION_META = Object.freeze({
  maxOutstanding: args.maxOutstanding,
  queueLimit: args.queueLimit,
  requestDeadlineMs: args.requestDeadlineMs,
})

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, code, message, data) => send({
  jsonrpc: '2.0',
  id,
  error: data === undefined ? { code, message } : { code, message, data },
})
const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError })

function formatOpenedRecord(record, evidenceTime) {
  const continuation = record.bodyNextCharOffset === undefined ? '' : ` · nextCharOffset=${record.bodyNextCharOffset}`
  const meta = `# ${record.title} (${record.id})\nkind=${record.kind} · scope=${record.scope} · status=${record.status} · trust=${record.trust} · tokens=${record.tokens} · body lines ${record.bodyOffset}-${record.bodyOffset + record.bodyLimit - 1} of ${record.bodyTotalLines}${record.bodyTruncated ? ' (truncated)' : ''}${continuation}\n${memoryEvidenceLabel(record, evidenceTime)}\n`
  return `${meta}\n${record.body}`
}

function callTool(name, input = {}) {
  if (CONTEXT_TOOL_NAMES.has(name) && !args.contextTools) {
    throw new Error(`${name} requires --context-tools`)
  }
  syncClientSessionBridge()
  switch (name) {
    case 'memory_search': {
      if (typeof input.query !== 'string' || input.query.trim().length === 0) throw new Error('memory_search requires a non-empty query')
      if (input.openTop !== undefined && typeof input.openTop !== 'boolean') throw new Error('memory_search openTop must be a boolean')
      if (input.verifyEvidence !== undefined && typeof input.verifyEvidence !== 'boolean') throw new Error('memory_search verifyEvidence must be a boolean')
      const doVerify = input.verifyEvidence === true || args.evidenceVerify === true
      const result = engine.search({
        query: input.query,
        limit: input.limit,
        kind: input.kind,
        status: input.status,
        source: input.source,
        version: input.version,
        includeExpired: input.includeExpired,
        sourceEvents: input.sourceEvents,
        evidenceSearch: args.evidenceSearch === true,
        asOf: input.asOf,
        verifyEvidence: doVerify,
        verifyMode: input.verifyMode ?? args.verifyMode,
      })
      const empty = result.hits.length === 0 && engine.list({ limit: 1, includeStatus: true, includeExpired: true }).length === 0
      const evidenceTime = result.verification?.asOf === undefined ? undefined : Date.parse(result.verification.asOf)
      const header = result.hits.length === 0
        ? empty ? 'No matching memory records. The visible archive is currently empty; further searches cannot find records until some are added.' : args.allTools ? 'No matching memory records. Try memory_grep or memory_index.' : 'No matching memory records. Refine the query or check original sources.'
        : `Memory search "${input.query}" (${result.hits.length} result${result.hits.length === 1 ? '' : 's'} shown)`
      const lines = result.hits.map((card, index) => {
        const summary = Array.from(String(card.summary || card.useWhen || '').replace(/\s+/g, ' ').trim())
        const preview = summary.slice(0, 240).join('') + (summary.length > 240 ? '…' : '')
        const event = card.sourceEvent === undefined ? '' : `\n   Source event: ${JSON.stringify(card.sourceEvent)}`
        return `${index + 1}. ${card.id}${card.trust === 'untrusted' ? ' [unverified]' : ''} [${card.status}] · ${card.title}${preview ? ` · ${preview}` : ''}\n   ${memoryEvidenceLabel(card, evidenceTime)}${event}`
      })
      let text = `${header}\n${lines.join('\n')}`
      if (doVerify && result.verification !== undefined) {
        const v = result.verification
        text += `\nVerification: status=${v.status}; accepted=${v.accepted}; reason=${v.reason}; acceptedIds=${JSON.stringify(v.acceptedIds)}`
        if (v.asOf !== undefined) text += `; asOf=${v.asOf}`
      }
      if (input.openTop && result.hits.length > 0) {
        const record = engine.open({ id: result.hits[0].id, maxChars: 2000 })
        if (record === undefined) throw new Error(`memory_open: no record ${result.hits[0].id}`)
        text += `\n\nTop result preview (up to 2,000 characters):\n${formatOpenedRecord(record, evidenceTime)}`
      }
      const response = textResult(text)
      if (args.evidenceSearch || doVerify) {
        response.structuredContent = {
          hits: result.hits.map(card => ({
            id: card.id, status: card.status, scope: card.scope, trust: card.trust,
            evidence: card.provenance?.evidence ?? null, sourceEvent: card.sourceEvent ?? null,
          })),
          ...(doVerify ? { verification: result.verification } : {}),
        }
      }
      return response
    }
    case 'memory_open': {
      if (input.eventIndex !== undefined) {
        const page = engine.openEvent({ id: input.id, eventIndex: input.eventIndex, charOffset: input.charOffset, maxChars: input.maxChars })
        if (page === undefined) throw new Error(`memory_open: no record ${input.id}`)
        return textResult(JSON.stringify(page))
      }
      const record = engine.open({ id: input.id, offset: input.offset, limit: input.limit, maxChars: input.maxChars, charOffset: input.charOffset })
      if (record === undefined) throw new Error(`memory_open: no record ${input.id}`)
      return textResult(formatOpenedRecord(record))
    }
    case 'memory_grep': {
      if (typeof input.pattern !== 'string' || input.pattern.length === 0) throw new Error('memory_grep requires a pattern')
      const result = engine.grep({ pattern: input.pattern, limit: input.limit, id: input.id })
      const lines = result.map((hit) => `${hit.id}:${hit.line} [${hit.status}; ${memoryEvidenceLabel(hit)}]: ${hit.text}`)
      return textResult(lines.length === 0 ? `No lines matching /${input.pattern}/.` : lines.join('\n'))
    }
    case 'memory_write': {
      if (typeof input.kind !== 'string' || !input.kind || typeof input.title !== 'string' || typeof input.body !== 'string') throw new Error('memory_write requires kind, title and body')
      const allowed = new Set(['kind', 'title', 'body', 'summary', 'useWhen', 'tags', 'scope', 'status', 'evidence', 'epistemicStatus', 'constraintKind', 'receipt'])
      if (Object.keys(input).some((key) => !allowed.has(key))) throw new Error('memory_write received an unsupported field')
      // An agent's assertion is useful context, but is not automatically a
      // verified fact. Explicit core/API writes retain their existing policy.
      const { evidence, epistemicStatus, constraintKind, receipt, ...fields } = input
      const provenance = {
        ...(evidence === undefined ? {} : { evidence }),
        ...(epistemicStatus === undefined ? {} : { epistemicStatus }),
        ...(constraintKind === undefined ? {} : { constraintKind }),
        ...(receipt === undefined ? {} : { receipt }),
      }
      const record = engine.write({
        ...fields,
        trust: 'untrusted',
        ...(Object.keys(provenance).length === 0 ? {} : { provenance }),
      })
      return textResult(`Stored ${record.id} (${record.kind}, scope=${record.scope}, ~${record.tokens} tokens). Path: ${record.path}`)
    }
    case 'memory_index': {
      const result = engine.index({ maxChars: input.maxChars })
      return textResult(buildCatalogInjection(profile, result.catalog))
    }
    case 'memory_list': {
      const cards = engine.list({ kind: input.kind, status: input.status, limit: input.limit, sort: input.sort, includeStatus: true })
      const lines = cards.map((card) => `${card.id} · ${card.kind} · ${card.status} · ${card.title}${card.cold ? ' · cold' : ''}`)
      return textResult(lines.length === 0 ? 'No memory records in the visible levels.' : lines.join('\n'))
    }
    case 'memory_forget': {
      const removed = engine.forget(input.id)
      return textResult(removed ? `Deleted ${input.id}.` : `No record ${input.id}; nothing deleted.`)
    }
    case 'memory_set_status': {
      const record = engine.setStatus(input.id, input.status)
      if (record === undefined) throw new Error(`memory_set_status: no record ${input.id}`)
      return textResult(`Updated ${record.id} status to ${record.status}.`)
    }
    case 'memory_restore': {
      const record = engine.restore(input.id)
      if (record === undefined) throw new Error(`memory_restore: no cold record ${input.id}`)
      return textResult(`Restored ${input.id} to the hot pool (${record.tokens} tokens).`)
    }
    case 'memory_compress': {
      const report = engine.compress({ level: input.level, targetRatio: input.targetRatio, minAgeMs: input.minAgeMs })
      return textResult(`cold-moved ${report.coldMoved.length} records; freed ${report.freedTokens} tokens (hot ${report.before.hot} → target ${report.targetTokens}). Cold records stay searchable/openable by id.`)
    }
    case 'memory_materialize': {
      const budgetTokens = input.budgetTokens ?? 2400
      const checkWorktree = input.checkWorktree !== false
      const result = engine.materializeContext({
        query: input.query,
        queryAlternatives: input.queryAlternatives,
        budgetTokens,
        pageTokenCap: input.pageTokenCap,
        variant: input.variant,
        includeCanonicalEvents: input.includeCanonicalEvents,
        enforceTotalBudget: true,
        worktree: checkWorktree ? { cwd: args.cwd, headCommit: input.headCommit } : undefined,
      })
      const usedTokens = result.tokens ?? result.budgetBreakdown?.totalTokens ?? 0
      const warnings = []
      if (result.activeConflicts?.length > 0) {
        warnings.push(`activeConflicts=${result.activeConflicts.length} (${result.activeConflicts.map((c) => c.groupKey).join(', ')})`)
      }
      if (result.staleReceipts?.length > 0) {
        warnings.push(`staleReceipts=${result.staleReceipts.length} (${result.staleReceipts.map((s) => s.id).join(', ')})`)
      }
      if (result.compactionOmissions?.length > 0) {
        const gapTotal = result.compactionOmissions.reduce((n, g) => n + Number(g.unarchivedCount ?? 0), 0)
        warnings.push(`compactionUnarchivedGaps=${gapTotal}`)
      }
      const header = `Materialized Extra-Context window (${result.includedIds.length} page(s), ${usedTokens}/${budgetTokens} tokens · session=${engine.sessionId}${warnings.length > 0 ? ` · ${warnings.join(' · ')}` : ''})`
      const bodyText = result.text && result.text.trim().length > 0 ? `\n\n${result.text}` : '\n\n(No visible pages matched or archive is empty.)'
      const response = textResult(`${header}${bodyText}`)
      response.structuredContent = {
        pager: result.pager,
        sessionId: engine.sessionId,
        budgetTokens,
        usedTokens,
        includedIds: result.includedIds,
        activeConflicts: result.activeConflicts,
        staleReceipts: result.staleReceipts,
        compactionOmissions: result.compactionOmissions,
        epistemicCounts: result.epistemicCounts,
      }
      return response
    }
    case 'memory_sync': {
      const mode = input.mode ?? 'delta'
      if (mode === 'delta') {
        const delta = engine.syncProjectDelta({
          ...(input.sinceRevision !== undefined ? { sinceRevision: input.sinceRevision } : {}),
          ...(input.afterId !== undefined ? { afterId: input.afterId } : {}),
          ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
          ...(input.includeLegacyZeroRevision !== undefined ? { includeLegacyZeroRevision: input.includeLegacyZeroRevision } : {}),
          excludeAuthorSession: input.excludeSelf ? engine.sessionId : undefined,
          limit: input.limit,
        })
        const summaryLines = [
          `L3 project delta (sinceRevision=${delta.sinceRevision} -> cursorRevision=${delta.cursorRevision}, changes=${delta.changesCount}, conflicts=${delta.activeConflicts.length})`,
        ]
        for (const card of delta.changes) {
          const role = card.provenance?.coordination?.projectRole ?? card.kind
          const topic = card.provenance?.coordination?.topicKey
          const conflictTag = card.provenance?.conflictUnresolved ? ' [CONFLICT]' : ''
          const claimTag = card.provenance?.coordination?.claimedBySession ? ` [CLAIMED:${card.provenance.coordination.claimedBySession}]` : ''
          summaryLines.push(`- [rev ${card.revision}] ${card.id} (${role}${topic ? ` · ${topic}` : ''}) [${card.status}]${conflictTag}${claimTag} · ${card.title}`)
        }
        if (delta.activeConflicts.length > 0) {
          summaryLines.push(`Active L3 conflicts: ${delta.activeConflicts.map((c) => `${c.topicKey} (${c.recordIds.join(' vs ')})`).join('; ')}`)
        }
        const response = textResult(summaryLines.join('\n'))
        response.structuredContent = delta
        return response
      }
      if (mode === 'publish') {
        if (typeof input.title !== 'string' || typeof input.body !== 'string' || typeof input.projectRole !== 'string') {
          throw new Error('memory_sync mode="publish" requires projectRole, title, and body')
        }
        const published = engine.writeProjectShared({
          projectRole: input.projectRole,
          topicKey: input.topicKey,
          contractVersion: input.contractVersion,
          modulePaths: input.modulePaths,
          title: input.title,
          summary: input.summary,
          useWhen: input.useWhen,
          body: input.body,
          epistemicStatus: input.epistemicStatus,
          receipt: input.receipt,
          supersedes: input.supersedes,
          expectedTopicRevision: input.expectedTopicRevision,
          onConflict: input.onConflict,
        })
        const conflictMsg = published.conflictDetected
          ? ` [CONFLICT DETECTED against ${published.conflictPeerIds.join(', ')} — both sides preserved]`
          : ''
        const overlapMsg = published.overlappingModuleContracts?.length > 0
          ? ` [OVERLAPPING MODULE CONTRACT: ${published.overlappingModuleContracts.map((o) => `${o.id}(${o.topicKey}:${o.sharedPaths.join(',')})`).join('; ')}]`
          : ''
        const response = textResult(`Published L3 ${input.projectRole} ${published.record.id} (rev=${published.record.revision}${input.topicKey ? `, topic=${input.topicKey}` : ''})${conflictMsg}${overlapMsg}`)
        response.structuredContent = published
        return response
      }
      if (mode === 'promote') {
        if (typeof input.sourceRecordId !== 'string' || typeof input.projectRole !== 'string') {
          throw new Error('memory_sync mode="promote" requires sourceRecordId and projectRole')
        }
        const promoted = engine.promoteToProject({
          sourceRecordId: input.sourceRecordId,
          projectRole: input.projectRole,
          topicKey: input.topicKey,
          contractVersion: input.contractVersion,
          modulePaths: input.modulePaths,
          supersedes: input.supersedes,
          expectedTopicRevision: input.expectedTopicRevision,
          onConflict: input.onConflict,
        })
        const conflictMsg = promoted.conflictDetected
          ? ` [CONFLICT DETECTED against ${promoted.conflictPeerIds.join(', ')}]`
          : ''
        const response = textResult(`Promoted L2 ${promoted.promotedFromRecordId} -> L3 ${promoted.record.id} (${input.projectRole}, rev=${promoted.record.revision})${conflictMsg}`)
        response.structuredContent = promoted
        return response
      }
      if (mode === 'resolve') {
        if (typeof input.topicKey !== 'string' || !Array.isArray(input.resolvesRecordIds) || typeof input.title !== 'string' || typeof input.body !== 'string') {
          throw new Error('memory_sync mode="resolve" requires topicKey, resolvesRecordIds, title, and body')
        }
        const resolved = engine.resolveProjectConflict({
          topicKey: input.topicKey,
          resolvesRecordIds: input.resolvesRecordIds,
          projectRole: input.projectRole ?? 'interface_contract',
          contractVersion: input.contractVersion,
          modulePaths: input.modulePaths,
          title: input.title,
          summary: input.summary,
          useWhen: input.useWhen,
          body: input.body,
          epistemicStatus: input.epistemicStatus,
          receipt: input.receipt,
        })
        const response = textResult(`Resolved L3 conflict on ${input.topicKey} (${resolved.resolvedRecordIds.join(' + ')} -> ${resolved.record.id}, rev=${resolved.record.revision})`)
        response.structuredContent = resolved
        return response
      }
      if (mode === 'claim') {
        if (typeof input.handoffRecordId !== 'string') {
          throw new Error('memory_sync mode="claim" requires handoffRecordId')
        }
        const claimed = engine.claimProjectHandoff({
          handoffRecordId: input.handoffRecordId,
          claimNote: input.claimNote,
        })
        const response = textResult(`Claimed L3 handoff ${claimed.record.id} for session ${claimed.claimedBySession} (rev=${claimed.record.revision})`)
        response.structuredContent = claimed
        return response
      }
      throw new Error(`memory_sync: unsupported mode "${mode}"`)
    }
    default:
      throw new Error(`unknown tool: ${name}`)
  }
}

function listVisibleTools() {
  const base = args.allTools ? TOOLS : TOOLS.filter((t) => CORE_TOOLS.has(t.name))
  return args.contextTools ? [...base, ...CONTEXT_TOOLS_LIST] : base
}

function invokeMethod(method, params) {
  switch (method) {
    case 'initialize': {
      syncClientSessionBridge()
      const manual = buildMemoryManual(profile, {
        agent: args.agent,
        root: engine.root,
        levels: Object.entries(engine.levels).filter(([, on]) => on).map(([level]) => level),
        allTools: args.allTools,
      })
      const empty = engine.list({ limit: 1, includeStatus: true, includeExpired: true }).length === 0
      const snapshot = empty ? '\n\nNo visible memory records at initialization. This is a snapshot: other sessions or later writes may add records. Skip an empty search only when you know no records have since been added.' : ''
      return {
        type: 'reply',
        result: {
          protocolVersion: PROTOCOL,
          capabilities: { tools: {}, resources: {}, prompts: {} },
          serverInfo: { name: 'memex', version: VERSION },
          instructions: manual + snapshot,
        },
      }
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return { type: 'none' }
    case 'ping':
      return { type: 'reply', result: {} }
    case 'tools/list':
      return {
        type: 'reply',
        result: { tools: listVisibleTools() },
      }
    case 'tools/call':
      try {
        return { type: 'reply', result: callTool(params?.name, params?.arguments ?? {}) }
      } catch (error) {
        return { type: 'reply', result: textResult(`Error: ${error instanceof Error ? error.message : String(error)}`, true) }
      }
    case 'resources/list':
      return { type: 'reply', result: { resources: RESOURCES } }
    case 'resources/read': {
      if (params?.uri === 'memory://catalog') {
        syncClientSessionBridge()
        const result = engine.index()
        return {
          type: 'reply',
          result: { contents: [{ uri: 'memory://catalog', mimeType: 'text/markdown', text: result.catalog }] },
        }
      }
      return { type: 'fail', code: -32602, message: `unknown resource: ${params?.uri}` }
    }
    case 'prompts/list':
      return { type: 'reply', result: { prompts: [] } }
    default:
      return { type: 'fail', code: -32601, message: `method not found: ${method}` }
  }
}

const requestQueue = []
const cancelledIds = new Set()
let activeCount = 0
let scheduledDrain = false
let scheduledAt = 0
let stdinEnded = false
let closed = false

function closeEngineOnce() {
  if (closed) return
  closed = true
  engine.close()
}

function executeOne(item, eventLoopLagMs = 0) {
  if (item.id !== undefined && cancelledIds.delete(item.id)) {
    fail(item.id, -32800, 'request cancelled before execution', { retryable: false, ...ADMISSION_META })
    return
  }
  const serviceStart = performance.now()
  const queueMs = Math.max(0, serviceStart - item.enqueuedAt)
  if (item.id !== undefined && args.requestDeadlineMs > 0 && queueMs > args.requestDeadlineMs) {
    fail(item.id, -32002, 'request_deadline_exceeded: queued past deadline', { retryable: true, ...ADMISSION_META })
    return
  }
  activeCount += 1
  try {
    const outcome = invokeMethod(item.method, item.params)
    if (outcome.type === 'none' || item.id === undefined) return
    if (outcome.type === 'fail') {
      fail(item.id, outcome.code, outcome.message)
      return
    }
    const serviceEnd = performance.now()
    const serviceMs = Math.max(0, serviceEnd - serviceStart)
    if (args.stageTiming && item.method === 'tools/call' && outcome.result && typeof outcome.result === 'object') {
      const serStart = performance.now()
      JSON.stringify(outcome.result)
      const serializationMs = Math.max(0, performance.now() - serStart)
      outcome.result.structuredContent = {
        ...(outcome.result.structuredContent ?? {}),
        _stageTiming: {
          queueMs: Number(queueMs.toFixed(3)),
          serviceMs: Number(serviceMs.toFixed(3)),
          serializationMs: Number(serializationMs.toFixed(3)),
          eventLoopLagMs: Number(eventLoopLagMs.toFixed(3)),
          queueDepthAtArrival: item.queueDepthAtArrival,
        },
      }
    }
    reply(item.id, outcome.result)
  } catch (error) {
    if (item.id !== undefined) fail(item.id, -32603, error instanceof Error ? error.message : String(error))
  } finally {
    activeCount -= 1
  }
}

function scheduleDrainIfNeeded() {
  if (scheduledDrain || requestQueue.length === 0) {
    if (stdinEnded && activeCount === 0 && requestQueue.length === 0) closeEngineOnce()
    return
  }
  scheduledDrain = true
  scheduledAt = performance.now()
  setImmediate(() => {
    scheduledDrain = false
    const lagMs = Math.max(0, performance.now() - scheduledAt)
    const nextItem = requestQueue.shift()
    if (nextItem !== undefined) executeOne(nextItem, lagMs)
    scheduleDrainIfNeeded()
  })
}

const maxAdmitted = args.maxOutstanding + args.queueLimit
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let newline = buffer.indexOf('\n')
  const arrivedAt = performance.now()
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    newline = buffer.indexOf('\n')
    if (line.length === 0) continue
    let message
    try {
      message = JSON.parse(line)
    } catch (error) {
      fail(null, -32700, `parse error: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    const { id, method, params } = message
    if (method === undefined) continue
    if (method === 'notifications/cancelled') {
      if (params?.requestId !== undefined) {
        if (cancelledIds.size > 4096) cancelledIds.clear()
        cancelledIds.add(params.requestId)
      }
      continue
    }
    if (id !== undefined && (activeCount + requestQueue.length) >= maxAdmitted) {
      fail(id, -32001, 'server_overloaded: admission queue limit exceeded; retry with backoff', {
        retryable: true,
        ...ADMISSION_META,
      })
      continue
    }
    requestQueue.push({
      id,
      method,
      params,
      enqueuedAt: arrivedAt,
      queueDepthAtArrival: activeCount + requestQueue.length,
    })
  }
  if (!scheduledDrain && activeCount === 0 && requestQueue.length > 0) {
    const first = requestQueue.shift()
    executeOne(first, 0)
  }
  scheduleDrainIfNeeded()
})
process.stdin.on('end', () => {
  stdinEnded = true
  if (!scheduledDrain && activeCount === 0 && requestQueue.length === 0) {
    closeEngineOnce()
  }
})
process.stdout.on('error', (error) => {
  if (error.code === 'EPIPE') process.exit(0)
})
process.on('SIGTERM', () => {
  closeEngineOnce()
})
