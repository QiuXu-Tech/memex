/**
 * Agent memory engine: one small facade over the core store + model profile.
 *
 * Used by every non-DSH integration (MCP server, Claude Code hooks, Codex
 * helper). It owns:
 *  - a LocalStoreCore rooted at `root` (default `$MEMEX_HOME`),
 *  - the sticky level settings for one session,
 *  - scope selection (deepest enabled level wins),
 *  - profile-aware token accounting for writes and reads,
 *  - catalog / search / grep / open / restore / cold-compress helpers.
 *
 * @module @qiuxu/memex-core/engine
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { LocalStoreCore } from './store.js'
import { materializeStoreContext } from './context-pager.js'
import { captureCompactionBoundary } from './compaction-capture.js'
import { claimProjectHandoff, promoteSessionRecordToProject, resolveProjectConflict, syncProjectDelta, writeProjectSharedRecord } from './project-coordination.js'
import { normalizeEvidenceQuery } from './evidence-query.js'
import { createEvidenceReader } from './evidence-reader.js'
import { verifySearchEvidence } from './evidence-verifier.js'
import { contextEventPage, memoryCaptureScope, memoryQueryTerms, memoryVisibleScopes, memoryWorkspaceKey } from '../index.js'
import { profileTokens, resolveModelProfile } from './model-profiles.js'

/** Default storage location for non-DSH agents (with legacy DSH_MEMORY_HOME fallback). */
export function defaultMemoryRoot() {
  if (process.env.MEMEX_HOME !== undefined) return process.env.MEMEX_HOME
  if (process.env.DSH_MEMORY_HOME !== undefined) return process.env.DSH_MEMORY_HOME
  const preferred = join(homedir(), '.memex')
  const legacy = join(homedir(), '.dsh-memory')
  return existsSync(legacy) && !existsSync(preferred) ? legacy : preferred
}

export class AgentMemory {
  constructor(options = {}) {
    this.root = options.root ?? defaultMemoryRoot()
    this.cwd = options.cwd ?? process.cwd()
    this.sessionId = options.sessionId ?? (process.env.MEMEX_SESSION || process.env.DSH_MEMORY_SESSION || `session-${randomUUID()}`)
    this.workspaceKey = options.workspaceKey ?? memoryWorkspaceKey(this.cwd, this.sessionId)
    this.agent = options.agent ?? 'generic-agent'
    this.allowEvalModes = options.allowEvalModes === true
    this.modelId = options.model ?? ''
    this.profile = resolveModelProfile(this.modelId, options.profileOverrides ?? {})
    this.store = new LocalStoreCore({
      root: this.root,
      capacityTokens: options.capacityTokens ?? 100_000_000,
      sessionCapacityTokens: options.sessionCapacityTokens ?? 10_000_000,
      defaultLevels: { l2: false, l3: false },
    })
    const requested = Array.isArray(options.levels) ? options.levels : this.profile.levels
    this.requestedLevels = new Set(requested)
    for (const level of requested) {
      if (level === 'l2' || level === 'l3') this.store.enableLevel(this.sessionId, level)
    }
    this.close = this.close.bind(this)
  }

  get openReceipt() {
    this.store.database()
    return this.store.lastOpenReceipt
  }

  get levels() {
    const sticky = this.store.getLevels(this.sessionId)
    return { l2: sticky.l2 && this.requestedLevels.has('l2'), l3: sticky.l3 && this.requestedLevels.has('l3') }
  }

  get scopes() {
    return memoryVisibleScopes(this.levels)
  }

  visibilityFilter() {
    return { workspaceKey: this.workspaceKey, scopes: this.scopes, sessionId: this.sessionId }
  }

  captureScope() {
    return memoryCaptureScope(this.levels) ?? 'workspace'
  }

  tokens(text) {
    return profileTokens(text, this.profile)
  }

  write(input) {
    const scope = input?.scope === 'session' || input?.scope === 'workspace' ? input.scope : this.captureScope()
    if (!this.scopes.includes(scope)) throw new Error(`memory: ${scope} scope is not enabled`)
    const body = String(input?.body ?? '')
    return this.store.write({
      ...input,
      scope,
      sessionId: scope === 'session' ? this.sessionId : '',
      workspaceKey: this.workspaceKey,
      tokens: Number.isSafeInteger(input?.tokens) && input.tokens > 0 ? input.tokens : this.tokens(body),
      tags: {
        ...(input?.tags ?? {}),
        agent: [this.agent],
        model: [this.profile.id],
      },
      provenance: {
        ...(input?.provenance ?? {}),
        agent: this.agent,
        model: this.modelId || this.profile.id,
        profile: this.profile.id,
      },
    })
  }

  /** Ranked card-level search over the visible levels, with optional opt-in evidence verification. */
  search({ query, limit, kind, status, source, version, includeExpired, sourceEvents = false, evidenceSearch = false, verifyEvidence = false, verifyMode, asOf, _readerStatsOut } = {}) {
    if (typeof sourceEvents !== 'boolean') throw new TypeError('memory: sourceEvents must be a boolean')
    if (typeof evidenceSearch !== 'boolean') throw new TypeError('memory: evidenceSearch must be a boolean')
    const normalized = normalizeEvidenceQuery(
      { query, kind, status, source, version, includeExpired, verifyEvidence, verifyMode, asOf },
      { visibility: this.visibilityFilter(), allowEvalModes: this.allowEvalModes },
    )
    const effectiveLimit = limit ?? this.profile.maxSearchResults
    const retrievalLimit = normalized.verifyEvidence ? Math.max(effectiveLimit, 5) : effectiveLimit
    const sharedReader = (evidenceSearch || normalized.verifyEvidence)
      ? createEvidenceReader({
          store: this.store,
          request: normalized.toStoreFilter({ includeExpired: true, excludeSuperseded: false, excludeExpired: false, evidenceCutoff: null }),
        })
      : undefined
    let result
    try {
      result = this.store.search({
        ...normalized.toStoreFilter(),
        query: normalized.query,
        evidenceSearch,
        limit: retrievalLimit,
        rerank: this.profile.rerank,
        maxTerms: this.profile.queryTerms?.maxTerms,
        ...(sharedReader ? { _reader: sharedReader } : {}),
      })
      if (normalized.verifyEvidence) {
        const { rescuedCards = [], ...verification } = verifySearchEvidence({
          store: this.store,
          visibility: this.visibilityFilter(),
          normalizedQuery: normalized,
          allowEvalModes: this.allowEvalModes,
          hits: result.hits,
          reader: sharedReader,
        })
        if (verification.accepted && verification.acceptedIds.length > 0) {
          const seen = new Set(result.hits.map((h) => h.id))
          const merged = [...result.hits]
          for (const card of rescuedCards) {
            if (!seen.has(card.id) && normalized.matchesCardFilter(card)) {
              seen.add(card.id)
              merged.push(card)
            }
          }
          const acceptedSet = new Set(verification.acceptedIds)
          result.hits = [
            ...merged.filter((h) => acceptedSet.has(h.id)),
            ...merged.filter((h) => !acceptedSet.has(h.id)),
          ].slice(0, effectiveLimit)
        } else {
          result.hits = result.hits.slice(0, effectiveLimit)
        }
        result.total = result.hits.length
        const displayedIds = result.hits.map((h) => h.id)
        const displayedSet = new Set(displayedIds)
        verification.candidateIds = displayedIds
        verification.returnedAcceptedIds = verification.acceptedIds.filter((id) => displayedSet.has(id))
        verification.readerStats = sharedReader.stats()
        result.verification = verification
      }
      if (_readerStatsOut && sharedReader) {
        Object.assign(_readerStatsOut, sharedReader.stats())
      }
    } finally {
      sharedReader?.close()
    }
    if (sourceEvents) {
      const patterns = memoryQueryTerms(query, 8).sort((left, right) => right.length - left.length)
        .map(term => ({ anchor: /[\d._:/-]/.test(term),
          expression: new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu') }))
      for (const card of result.hits.slice(0, 8)) {
        const event = this.#findSourceEvent(card, patterns)
        if (event !== undefined) card.sourceEvent = event
      }
    }
    return result
  }

  verifyEvidence(options = {}) {
    return this.search({ ...options, verifyEvidence: true })
  }

  #findSourceEvent(card, patterns) {
    const seqs = card.provenance?.shadowedSeqs
    if (!Array.isArray(seqs) || seqs.length === 0 || patterns.length === 0) return undefined
    const events = this.store.listContextEvents(card.id)
    const seen = new Set()
    let best
    for (const event of events) {
      const eventIndex = seqs.indexOf(event.sequence) + 1
      const part = event.attachments.find(item => item?.rawEvent !== undefined)
      if (!eventIndex || part === undefined || seen.has(eventIndex)) continue
      seen.add(eventIndex)
      const raw = JSON.stringify(part.rawEvent)
      for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
        if (raw[token.index + token[0].length] === ':') continue
        const value = JSON.parse(token[0])
        let score = 0
        let firstMatch
        let firstAnchor
        for (const { anchor, expression } of patterns) {
          const match = expression.exec(value)
          if (match === null) continue
          score += anchor ? patterns.length + 1 : 1
          firstMatch ??= match
          if (anchor) firstAnchor ??= match
        }
        if (!score || score < (best?.score ?? 0) || (score === best?.score && value.length < best.valueLength)) continue
        const at = (firstAnchor ?? firstMatch).index
        const encodedPrefix = JSON.stringify(value.slice(0, at)).length - 2
        let charOffset = Math.max(0, token.index + 1 + encodedPrefix - 80)
        if (charOffset > 0 && /[\uDC00-\uDFFF]/.test(raw[charOffset]) && /[\uD800-\uDBFF]/.test(raw[charOffset - 1])) charOffset -= 1
        best = { score, valueLength: value.length, locator: { id: card.id, eventIndex, charOffset } }
      }
    }
    return best?.locator
  }

  open({ id, offset, limit, maxChars, charOffset } = {}) {
    const record = this.store.get(id, this.visibilityFilter())
    if (record === undefined) return undefined
    const max = Math.floor(Math.min(Math.max(Number(maxChars) || this.profile.openMaxChars, 400), 240_000))
    const fullBody = String(record.body ?? '')
    const lines = fullBody.split('\n')
    const start = Math.min(lines.length, Math.max(0, Math.floor(Number(offset) || 1) - 1))
    const count = Number(limit) > 0 ? Math.min(Math.floor(Number(limit)), 400) : lines.length
    const end = Math.min(lines.length, start + count)
    const body = lines.slice(start, end).join('\n')
    const chars = Array.from(body)
    const charStart = Math.min(chars.length, Math.max(0, Math.floor(Number(charOffset) || 0)))
    const charEnd = Math.min(chars.length, charStart + max)
    const clipped = chars.slice(charStart, charEnd).join('')
    return {
      ...record,
      body: clipped,
      bodyOffset: start + 1,
      bodyLimit: end - start,
      bodyTotalLines: lines.length,
      bodyTotalChars: Array.from(fullBody).length,
      bodyCharOffset: charStart,
      bodyNextCharOffset: charEnd < chars.length ? charEnd : undefined,
      bodyTruncated: charStart > 0 || charEnd < chars.length || start > 0 || end < lines.length,
    }
  }

  openEvent({ id, eventIndex, charOffset, maxChars } = {}) {
    const record = this.store.get(id, this.visibilityFilter())
    if (record === undefined) return undefined
    const seqs = record.provenance?.shadowedSeqs
    if (!Number.isSafeInteger(eventIndex) || eventIndex < 1 || !Array.isArray(seqs) || eventIndex > seqs.length) throw new Error('memory_open: source event index is unavailable')
    const event = this.store.listContextEvents(id, { sequence: seqs[eventIndex - 1] }).find((item) => item.attachments.some((part) => part?.rawEvent !== undefined))
    if (event === undefined) throw new Error('memory_open: raw source event is unavailable')
    const max = Math.floor(Math.min(Math.max(Number(maxChars) || this.profile.openMaxChars, 400), 240000))
    return contextEventPage(record, event, eventIndex, { charOffset: charOffset ?? 0, maxChars: max })
  }

  grep({ pattern, limit, id } = {}) {
    return this.store.grep({
      pattern,
      ...(id === undefined ? {} : { id }),
      workspaceKey: this.workspaceKey,
      scopes: this.scopes,
      sessionId: this.sessionId,
      limit: limit ?? 30,
    })
  }

  materializeContext(options = {}) {
    return materializeStoreContext({
      store: this.store,
      workspaceKey: options.workspaceKey ?? this.workspaceKey,
      scopes: options.scopes ?? this.scopes,
      sessionId: options.sessionId ?? this.sessionId,
      budgetTokens: options.budgetTokens,
      variant: options.variant,
      pinnedIds: options.pinnedIds,
      reserveTokens: options.reserveTokens,
      query: options.query,
      queryAlternatives: options.queryAlternatives,
      learnedRerank: options.learnedRerank,
      learnedTopK: options.learnedTopK,
      alwaysIncludeIds: options.alwaysIncludeIds,
      learnedPageMaxTokens: options.learnedPageMaxTokens,
      pageTokenCap: options.pageTokenCap,
      tokenCounter: options.tokenCounter,
      tokenizerName: options.tokenizerName,
      includeCanonicalEvents: options.includeCanonicalEvents,
      enforceTotalBudget: options.enforceTotalBudget,
      diversify: options.diversify,
      worktree: options.worktree,
    })
  }

  captureCompaction(options = {}) {
    return captureCompactionBoundary(this, options)
  }

  writeProjectShared(options = {}) {
    return writeProjectSharedRecord(this, options)
  }

  promoteToProject(options = {}) {
    return promoteSessionRecordToProject(this, options)
  }

  resolveProjectConflict(options = {}) {
    return resolveProjectConflict(this, options)
  }

  claimProjectHandoff(options = {}) {
    return claimProjectHandoff(this, options)
  }

  syncProjectDelta(options = {}) {
    return syncProjectDelta(this.store, {
      workspaceKey: options.workspaceKey ?? this.workspaceKey,
      ...options,
    })
  }

  index({ maxChars } = {}) {
    const budgetChars = Math.round((this.profile.catalogTokens ?? 900) * (this.profile.charsPerToken ?? 4))
    const effectiveMaxChars = Math.max(2400, Math.min(24_000, maxChars ?? budgetChars))
    const catalog = this.store.catalog({
      workspaceKey: this.workspaceKey,
      scopes: this.scopes,
      sessionId: this.sessionId,
      maxChars: effectiveMaxChars,
    })
    const facets = this.store.facets({ workspaceKey: this.workspaceKey, scopes: this.scopes, sessionId: this.sessionId })
    return { catalog, facets, levels: this.levels, scopes: this.scopes, profile: this.profile.id, root: this.root }
  }

  list({ kind, status, limit, sort, includeStatus, includeExpired } = {}) {
    return this.store.list({
      workspaceKey: this.workspaceKey,
      scopes: this.scopes,
      sessionId: this.sessionId,
      ...(kind === undefined ? {} : { kind }),
      ...(status === undefined ? {} : { status }),
      ...(limit === undefined ? {} : { limit }),
      ...(sort === undefined ? {} : { sort }),
      ...(includeStatus === undefined ? {} : { includeStatus }),
      ...(includeExpired === undefined ? {} : { includeExpired }),
    })
  }

  forget(id) {
    return this.store.forget(id, this.visibilityFilter())
  }

  setStatus(id, status) {
    return this.store.setStatus(id, status, this.visibilityFilter())
  }

  restore(id) {
    return this.store.restoreCold(id, this.visibilityFilter())
  }

  compress({ level = '', targetRatio = 0.6, limit, minAgeMs } = {}) {
    const scope = level === 'l2' ? 'session' : level === 'l3' ? 'workspace' : this.captureScope()
    if (!this.scopes.includes(scope)) throw new Error(`memory: ${scope} scope is not enabled`)
    const report = this.store.compressCold({
      workspaceKey: this.workspaceKey,
      scope,
      sessionId: this.sessionId,
      targetRatio,
      ...(Number.isSafeInteger(limit) ? { limit } : {}),
      ...(Number.isFinite(minAgeMs) ? { minAgeMs } : {}),
    })
    this.store.recordCompression({
      sessionId: this.sessionId,
      level: scope === 'session' ? 'l2' : 'l3',
      strategy: 'cold',
      beforeHot: report.before.hot,
      afterHot: this.store.facets({ workspaceKey: this.workspaceKey, scopes: this.scopes, sessionId: this.sessionId }).hotTokens,
      coldMoved: report.coldMoved.length,
      digests: 0,
      llmCalls: 0,
      errors: [],
    })
    return report
  }

  stats() {
    const { facets, levels, scopes } = this.index()
    return { root: this.root, agent: this.agent, model: this.modelId || this.profile.id, profile: this.profile.id, workspaceKey: this.workspaceKey, sessionId: this.sessionId, levels, scopes, facets }
  }

  close() {
    try {
      this.store.close()
    } catch {
      // Best-effort close for short-lived CLI processes.
    }
  }
}

export function createAgentMemory(options) {
  return new AgentMemory(options)
}
