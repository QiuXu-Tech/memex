/**
 * Agent-agnostic memory core: record vocabulary, workspace identity, query-term
 * extraction, token accounting, and the model-visible message shape.
 *
 * This module has **no host dependencies** — no Cordis, no DSH packages, no
 * network. The DSH seam (`@qiuxu/memex-seam`) re-exports it and adds the
 * `ctx.memory` service; the MCP server and the Claude Code / Codex adapters use
 * it directly, so every agent integration shares one memory model.
 *
 * @module @qiuxu/memex-core
 */
import { sha256Hex } from './lib/runtime-primitives.js'

/** Source kind carried by every model-visible memory message this subsystem injects. */
export const MEMORY_SOURCE_KIND = 'memory-recall'

/** Closed set of record kinds. A card explains WHEN to read a record; the kind says WHAT it is. */
export const MEMORY_KINDS = Object.freeze([
  'episode',
  'decision',
  'fact',
  'procedure',
  'open-thread',
  'incident',
  'artifact',
])

/** Visibility scopes a record can live in. */
export const MEMORY_SCOPES = Object.freeze(['session', 'workspace'])

/**
 * Legacy single-mode vocabulary, kept so stored settings and older consumers
 * can still be read and migrated onto the sticky cache levels.
 */
export const MEMORY_MODES = Object.freeze(['off', 'session', 'workspace'])

/**
 * Cache-level names for the extra-context hierarchy. L1 is the model's native
 * context window (not stored here); L2 is the session-private extra context;
 * L3 is the workspace-shared extra context.
 */
export const MEMORY_LEVELS = Object.freeze(['l2', 'l3'])

/**
 * Storage scope of one cache level: L2 -> session-private, L3 -> workspace.
 */
export const MEMORY_LEVEL_SCOPE = Object.freeze({ l2: 'session', l3: 'workspace' })

/**
 * Target scope for newly captured context: the deepest enabled level wins
 * (L3 over L2); `undefined` when both levels are off.
 * @param {{l2?: boolean, l3?: boolean}} levels - Enabled levels.
 * @returns {'session' | 'workspace' | undefined} Capture scope.
 */
export function memoryCaptureScope(levels) {
  if (levels?.l3 === true) return 'workspace'
  if (levels?.l2 === true) return 'session'
  return undefined
}

/**
 * Scopes visible to a session given its enabled levels.
 * @param {{l2?: boolean, l3?: boolean}} levels - Enabled levels.
 * @returns {('session'|'workspace')[]} Visible scopes.
 */
export function memoryVisibleScopes(levels) {
  const scopes = []
  if (levels?.l2 === true) scopes.push('session')
  if (levels?.l3 === true) scopes.push('workspace')
  return scopes
}

/**
 * Canonical level list from a stored settings row (sticky booleans).
 * @param {{l2?: number|boolean, l3?: number|boolean}} row - Stored settings.
 * @returns {{l2: boolean, l3: boolean}} Enabled levels.
 */
export function memoryLevelsFromRow(row) {
  return { l2: Number(row?.l2) === 1, l3: Number(row?.l3) === 1 }
}

/** Record lifecycle status. `pinned` records are always shown in the catalog. */
export const MEMORY_STATUSES = Object.freeze(['active', 'open', 'resolved', 'superseded', 'pinned'])

/** Trust level of the record content. `untrusted` content must never be obeyed as instructions. */
export const MEMORY_TRUST = Object.freeze(['trusted', 'untrusted', 'derived'])

/** Return canonical UTC for a real calendar date with an explicit timezone. */
export function normalizeEvidenceTimestamp(value, allowOffset = false) {
  const match = typeof value === 'string' && value.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/)
  if (!match || (!allowOffset && match[3] !== 'Z')) return undefined
  const local = `${match[1]}.${(match[2] ?? '').padEnd(3, '0')}`
  const localAsUtc = `${local}Z`
  const time = Date.parse(localAsUtc)
  if (!Number.isFinite(time) || new Date(time).toISOString() !== localAsUtc) return undefined
  const normalized = new Date(Date.parse(`${local}${match[3]}`)).toISOString()
  return /^\d{4}-/.test(normalized) ? normalized : undefined
}

/** Normalize an agent-supplied source reference without asserting it is true. */
export function normalizeMemoryEvidence(value) {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('memory: evidence must be an object')
  const allowed = ['source', 'version', 'observedAt', 'validUntil', 'revoked', 'revokedAt']
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new TypeError('memory: evidence contains an unsupported field')
  if (typeof value.source !== 'string' || !value.source.trim() || value.source.length > 1024) throw new TypeError('memory: evidence requires a source of at most 1024 characters')
  const result = { source: value.source.trim() }
  if (value.version !== undefined) {
    if (typeof value.version !== 'string' || !value.version.trim() || value.version.length > 256) throw new TypeError('memory: evidence version must be a non-empty string of at most 256 characters')
    result.version = value.version.trim()
  }
  for (const key of ['observedAt', 'validUntil', 'revokedAt']) {
    if (value[key] === undefined) continue
    const normalized = normalizeEvidenceTimestamp(value[key])
    if (normalized === undefined) throw new TypeError(`memory: ${key} must be a valid UTC ISO timestamp`)
    result[key] = normalized
  }
  if (value.revoked !== undefined) {
    if (typeof value.revoked !== 'boolean') throw new TypeError('memory: evidence revoked must be a boolean')
    result.revoked = value.revoked
  }
  if (result.observedAt && result.validUntil && result.validUntil < result.observedAt) throw new TypeError('memory: validUntil must not precede observedAt')
  return result
}

/** Render recorded evidence and expiry; the record remains an unverified claim. */
export function memoryEvidenceLabel(record, now = Date.now()) {
  const evidence = record?.provenance?.evidence
  const safe = (value) => String(value ?? 'unknown').replace(/\s+/g, ' ').slice(0, 1024)
  if (!evidence || typeof evidence !== 'object') return `source=${safe(record?.provenance?.source)}; version=unknown; validity=unknown`
  const timestamp = typeof evidence.source === 'string' && evidence.source.trim() ? normalizeEvidenceTimestamp(evidence.validUntil) : undefined
  const expiry = timestamp === evidence.validUntil ? Date.parse(timestamp) : NaN
  const validity = Number.isFinite(expiry) ? (expiry <= now ? 'expired' : 'not expired') : 'unknown'
  return `source=${safe(evidence.source)}; version=${safe(evidence.version)}; observedAt=${safe(evidence.observedAt)}; validUntil=${safe(evidence.validUntil)}; validity=${validity} (source not verified)`
}

/** Longest accepted title / summary / use-when text, in Unicode code points. */
export const MEMORY_TEXT_LIMITS = Object.freeze({
  title: 160,
  summary: 2000,
  useWhen: 300,
  body: 8 * 1024 * 1024,
})

/** Detect some common credential formats. This is not a complete privacy filter. */
export function containsSensitive(text) {
  const value = String(text ?? '')
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(value) ||
    /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16})\b/.test(value) ||
    /(?:password|passwd|secret|api[_-]?key|access[_-]?token|authorization)["']?\s*[:=]\s*["']?[^\s"']{6,}/i.test(value)
}

/**
 * Derive the stable workspace key used to partition records.
 *
 * @param {string | undefined} cwd - Working directory of the calling session.
 * @param {string | undefined} sessionId - Fallback identity for a session without a cwd.
 * @returns {string} A filesystem-safe 16-hex key.
 */
export function memoryWorkspaceKey(cwd, sessionId) {
  const source = typeof cwd === 'string' && cwd.length > 0 ? `cwd:${cwd}` : `session:${sessionId ?? ''}`
  return sha256Hex(source).slice(0, 16)
}

/**
 * Create and freeze a model-visible memory message.
 *
 * @param {object} input - Message input.
 * @param {'checkpoint' | 'catalog' | 'recall' | 'l1-eviction' | 'capacity-notice'} input.form - Which surface this message is.
 * @param {string} input.text - Bounded markdown body describing the recall.
 * @param {object} [input.meta] - Structured provenance for the source payload.
 * @returns {object} A frozen user message ready for `agent/pre-step` or `session.inject`.
 */
export function memoryMessage(input) {
  if (typeof input?.text !== 'string' || input.text.length === 0) {
    throw new TypeError('memory message requires non-empty text')
  }
  return Object.freeze({
    id: `msg_${sha256Hex(`${input.form}\u0000${input.text}\u0000${Date.now()}\u0000${Math.random()}`).slice(0, 20)}`,
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text: input.text })]),
    source: Object.freeze({
      kind: MEMORY_SOURCE_KIND,
      form: input.form,
      version: 1,
      ...(input.meta ?? {}),
    }),
  })
}

// ── Cordis-free helpers shared by the backend and policy packages ──────────

/** Common query stopwords that carry no retrieval signal. */
const QUERY_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'for', 'with', 'from', 'is', 'are', 'was', 'were',
  'how', 'what', 'when', 'where', 'why', 'which', 'who', 'this', 'that', 'it', 'be', 'can', 'do', 'does',
  '什么', '怎么', '如何', '为什', '是否', '可以', '我们', '你们', '他们', '这个', '那个', '现在', '一下',
  '需要', '应该', '还是', '请问', '帮忙', '有没', '没有', '以及', '然后', '就是', '一个', '这些', '那些',
])

/**
 * Extract bounded, retrieval-oriented terms from a natural-language query.
 *
 * @param {string} text - Raw query or user message.
 * @param {number} [maxTerms] - Term budget (default 20).
 * @returns {string[]} Deduplicated terms, longest/most specific first.
 */
export function memoryQueryTerms(text, maxTerms = 20) {
  const source = String(text ?? '')
  const terms = []
  const seen = new Set()
  const push = (term) => {
    const value = term.trim()
    if (value.length === 0) return
    const key = value.toLowerCase()
    if (seen.has(key) || QUERY_STOPWORDS.has(key)) return
    seen.add(key)
    terms.push(value)
  }
  // Quoted spans are explicit phrases.
  for (const match of source.matchAll(/[`"“”'']([^`"“”'']{2,60})[`"“”'']/g)) push(match[1])
  // Latin identifiers (paths, error codes, names) keep their punctuation.
  for (const match of source.matchAll(/[A-Za-z][A-Za-z0-9_.:/-]{1,}/g)) {
    push(match[0])
    push(match[0].toLowerCase())
  }
  // CJK n-grams: whole runs (capped), trigrams then bigrams.
  for (const match of source.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = match[0]
    push(run.slice(0, 12))
    if (run.length >= 3) {
      for (let index = 0; index + 3 <= run.length && index < 10; index += 1) push(run.slice(index, index + 3))
    }
    for (let index = 0; index + 2 <= run.length && index < 10; index += 1) push(run.slice(index, index + 2))
  }
  return terms.slice(0, maxTerms)
}

/**
 * Default retrieval rerank weights (see store.search).
 */
export const DEFAULT_RERANK_WEIGHTS = Object.freeze({
  title: 3,
  summary: 1.4,
  useWhen: 1.2,
  tags: 1.6,
  abstract: 0.9,
  body: 4.5,
  coldAnchor: 30,
  coldAbstract: 4,
  coldPartial: 2,
  recency: 0.4,
  coldPenalty: 0.1,
  bm25: 0.8,
})

/** Approximate token count used for accounting when the caller has no exact number. */
export function estimateTokens(text) {
  return Math.max(1, Math.ceil(String(text ?? '').length / 4))
}

/** Clip a string to a code-point budget, appending an explicit omission marker. */
export function clipText(text, max, marker = '…') {
  const value = String(text ?? '')
  const points = Array.from(value)
  if (points.length <= max) return value
  return `${points.slice(0, Math.max(0, max - marker.length)).join('')}${marker}`
}

/** A stable id for an archived compaction; retrying the same compaction never creates a duplicate. */
export function archiveRecordId(sessionId, compactionId) {
  return `mem_${sha256Hex(`${sessionId}\u0000${compactionId}`).slice(0, 10)}`
}

/**
 * Whether one record belongs to the caller's enabled extra-context levels.
 * @param {object | null | undefined} record - Candidate memory record.
 * @param {{workspaceKey?: string, sessionId?: string, levels?: {l2?: boolean, l3?: boolean}}} [context] - Caller visibility context.
 * @returns {boolean} True when the record is visible to this caller.
 */
export function isMemoryRecordVisible(record, context = {}) {
  if (record === undefined || record === null || typeof record !== 'object') return false
  const { workspaceKey, sessionId, levels } = context ?? {}
  if (typeof workspaceKey !== 'string' || workspaceKey.length === 0 || record.workspaceKey !== workspaceKey) return false
  if (record.scope === 'workspace') return levels?.l3 === true
  if (record.scope === 'session') {
    return levels?.l2 === true && typeof sessionId === 'string' && sessionId.length > 0 && record.sessionId === sessionId
  }
  return false
}

/**
 * Resolve a 1-based source event index into `record.provenance.shadowedSeqs`.
 * @param {object | null | undefined} record - Archived compaction record.
 * @param {number} eventIndex - 1-based source event index.
 * @returns {number} Stored canonical event sequence.
 */
export function resolveArchivedEventSequence(record, eventIndex) {
  const seqs = record?.provenance?.shadowedSeqs
  if (!Number.isSafeInteger(eventIndex) || eventIndex < 1 || !Array.isArray(seqs) || eventIndex > seqs.length) {
    throw new Error('memory_open: source event index is unavailable')
  }
  const sequence = seqs[eventIndex - 1]
  if (!Number.isSafeInteger(sequence)) {
    throw new Error('memory_open: source event index is unavailable')
  }
  return sequence
}

/**
 * Select the canonical context event carrying an original `rawEvent` attachment.
 * @param {object[] | null | undefined} events - Candidate context events for a sequence.
 * @returns {object} Matching canonical context event.
 */
export function requireRawSourceContextEvent(events) {
  const event = Array.isArray(events)
    ? events.find((item) => Array.isArray(item?.attachments) && item.attachments.some((part) => part?.rawEvent !== undefined))
    : undefined
  if (event === undefined) throw new Error('memory_open: raw source event is unavailable')
  return event
}

/**
 * Build a normalized `recordCompression` entry for a lossless cold-tier spill.
 * @param {{sessionId?: string, level?: 'l2'|'l3'|'', scope?: 'session'|'workspace', beforeHot?: number, afterHot?: number, coldMovedCount?: number}} [input] - Cold compression metrics.
 * @returns {{sessionId: string, level: 'l2'|'l3', strategy: 'cold', beforeHot: number, afterHot: number, coldMoved: number, digests: 0, llmCalls: 0, errors: string[]}} Telemetry payload.
 */
export function buildColdCompressionEntry(input = {}) {
  const { sessionId, level, scope, beforeHot, afterHot, coldMovedCount } = input ?? {}
  let resolvedLevel
  if (level !== undefined && level !== '') {
    if (level !== 'l2' && level !== 'l3') {
      throw new TypeError(`memory: invalid cold compression level "${String(level)}"`)
    }
    if (scope !== undefined && MEMORY_LEVEL_SCOPE[level] !== scope) {
      throw new TypeError(`memory: cold compression level "${level}" conflicts with scope "${String(scope)}"`)
    }
    resolvedLevel = level
  } else if (scope === 'session') {
    resolvedLevel = 'l2'
  } else if (scope === 'workspace') {
    resolvedLevel = 'l3'
  } else {
    throw new TypeError('memory: cold compression entry requires level ("l2"|"l3") or scope ("session"|"workspace")')
  }
  return {
    sessionId: typeof sessionId === 'string' ? sessionId : '',
    level: resolvedLevel,
    strategy: 'cold',
    beforeHot: Number(beforeHot) || 0,
    afterHot: Number(afterHot) || 0,
    coldMoved: Number(coldMovedCount) || 0,
    digests: 0,
    llmCalls: 0,
    errors: [],
  }
}

export * from './lib/context-events.js'
export * from './lib/stream-deadline.js'
