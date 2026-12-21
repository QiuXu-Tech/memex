/**
 * Context pager (context-materialization step 2, upgraded in W1/W2 for
 * epistemic badges, worktree receipt freshness, compaction omission visibility,
 * and dual-side conflict preservation).
 *
 * Selects a resident set from the store (pinned/open/recent hot pages), uses
 * canonical events when they exist, and hands the set to the deterministic
 * materializer. The pager never invents content; it either replays canonical
 * events, falls back to the rendered record body, or emits an explicit conflict
 * guard summarizing all competing sides when budget cannot fit every full body.
 */
import { prepareCachedStatement, sha256Hex } from './runtime-primitives.js'
import { materializeContext, resolveContextVariant } from './context-materializer.js'
import { constraintClauses, matchesConstraintRetraction } from './compaction-capture.js'
import { eventsToMaterializerPages } from './context-events.js'
import {
  classifyRecordEpistemic,
  evaluateWorktreeFreshness,
  findMaterializationConflicts,
  formatEpistemicBadge,
  resolveGitHeadCommitSync,
} from './epistemic-contract.js'
import { memoryQueryTerms } from '../index.js'

export const CONTEXT_PAGER_VERSION = '0.15.0'

const byId = (rows) => {
  const map = new Map()
  for (const row of rows) if (row !== undefined && row !== null && typeof row.id === 'string') map.set(row.id, row)
  return [...map.values()]
}

const ARCHIVE_CARD_TOKENS = 2000

function scrubRetractedConstraintLines(text, row, specs, startLine = 0) {
  const epoch = Number(row.provenance?.compactionBoundary?.epoch ?? NaN)
  if (!text || !Number.isFinite(epoch) || !specs.length) return text
  const applicable = specs.filter(spec => spec?.epoch >= epoch)
  if (!applicable.length) return text
  return text.split('\n').map((line, offset) => {
    const lineNumber = startLine + offset
    return constraintClauses(line).map((clause, clauseIndex) => {
      for (const spec of applicable) {
        // Epoch-only records do not establish order within the same batch.
        if (spec.archiveRecordId === row.id && Number.isSafeInteger(spec.transcriptLine)) {
          if (lineNumber > spec.transcriptLine) continue
          if (lineNumber === spec.transcriptLine && clauseIndex > spec.clauseIndex) continue
        }
        if (matchesConstraintRetraction(clause, spec)) return `[constraint retracted in epoch #${spec.epoch}]`
      }
      return clause
    }).join('')
  }).join('\n')
}

const CARD_HEADINGS = ['Primary Request and Intent', 'Key Technical Concepts', 'Files and Code', 'Errors and fixes', 'Pending Tasks', 'Current Work', 'Optional Next Step']

/** Project an oversized archive row into a source-marked card; the record file stays intact. */
function archiveCard(row, query) {
  const body = String(row.body ?? row.summary ?? '')
  const lower = body.toLowerCase()
  const terms = memoryQueryTerms(query ?? '', 20).filter((term) => term.length >= 3).sort((a, b) => b.length - a.length)
  const match = terms.map((term) => lower.indexOf(term.toLowerCase())).find((index) => index >= 0)
  if (match !== undefined) {
    const start = Math.max(0, match - 100)
    return `> [archive card; source: ${row.id}; original archive remains intact]\n\n# ${row.title ?? row.id}\n\n${body.slice(start, start + 1200).trimEnd()}\n\n> [end archive card]`
  }
  const sections = []
  for (const heading of CARD_HEADINGS) {
    const start = body.indexOf(`## ${heading}`)
    if (start < 0) continue
    let end = body.length
    for (const other of CARD_HEADINGS) {
      const next = body.indexOf(`## ${other}`, start + 3)
      if (next >= 0) end = Math.min(end, next)
    }
    sections.push(body.slice(start, end).trim())
  }
  const excerpt = sections.length > 0 ? sections.join('\n\n') : body.slice(0, 2000)
  return `> [archive card; source: ${row.id}; original archive remains intact]\n\n# ${row.title ?? row.id}\n\n${excerpt.slice(0, 4000).trimEnd()}\n\n> [end archive card]`
}

export function materializeStoreContext(input = {}) {
  const store = input.store
  if (store === undefined || typeof store.list !== 'function') throw new TypeError('materializeStoreContext: store is required')
  const filter = {
    workspaceKey: input.workspaceKey,
    scopes: input.scopes,
    sessionId: input.sessionId,
    kind: input.kind,
    status: undefined,
    excludeSuperseded: true,
    excludeExpired: true,
  }
  const noVisibleScopes = Array.isArray(input.scopes) && !input.scopes.some((scope) => scope === 'workspace' || scope === 'session')
  const requiredIds = [...new Set([...(input.alwaysIncludeIds ?? []), ...(input.pinnedIds ?? [])])]
  if (requiredIds.length > 256) throw new RangeError('context pager: at most 256 required record IDs')
  const requiredRows = noVisibleScopes || typeof store.get !== 'function' ? [] : requiredIds.map(id => store.get(id, filter)).filter(Boolean)
  const queries = typeof input.query === 'string' && input.query.trim() !== ''
    ? [...new Set([input.query, ...(Array.isArray(input.queryAlternatives) ? input.queryAlternatives.filter((q) => typeof q === 'string' && q.trim() && q.length <= 160).slice(0, 3) : [])])]
    : []
  const searchResults = !noVisibleScopes && typeof store.search === 'function' ? queries.map((query) => store.search({ ...filter, query, limit: 8, excludeSuperseded: true }).hits) : []
  const fused = new Map()
  for (const hits of searchResults) for (const [rank, row] of hits.entries()) {
    const entry = fused.get(row.id) ?? { row, score: 0 }
    entry.score += 1 / (60 + rank + 1)
    fused.set(row.id, entry)
  }
  const queryHits = [...fused.values()].sort((a, b) => b.score - a.score).map((entry) => entry.row).filter((row) => {
    if (row.status === 'superseded') return false
    if (input.workspaceKey !== undefined && row.workspaceKey !== input.workspaceKey) return false
    if (input.kind !== undefined && row.kind !== input.kind) return false
    if (Array.isArray(input.scopes) && !input.scopes.includes(row.scope)) return false
    if (row.scope === 'session' && row.sessionId !== input.sessionId) return false
    return true
  }).slice(0, 8)
  let ledgerAndReceiptRows = []
  if (!noVisibleScopes && typeof store.database === 'function' && typeof store.cardFromRow === 'function' && input.workspaceKey !== undefined) {
    const allowWorkspace = !Array.isArray(input.scopes) || input.scopes.includes('workspace')
    const allowSession = (!Array.isArray(input.scopes) || input.scopes.includes('session')) && typeof input.sessionId === 'string' && input.sessionId.length > 0
    const rawLedgerRows = prepareCachedStatement(store.database(), `
      SELECT * FROM records
      WHERE workspace_key = ?
        AND status != 'superseded'
        AND (
          (? = 1 AND scope = 'workspace')
          OR (? = 1 AND scope = 'session' AND session_id = ?)
        )
        AND json_valid(provenance_json)
        AND (
          COALESCE(json_extract(provenance_json, '$.compactionBoundary.unarchivedCount'), 0) > 0
          OR json_type(provenance_json, '$.receipt') = 'object'
          OR json_extract(provenance_json, '$.conflictUnresolved') = 1
        )
      ORDER BY created_at ASC
      LIMIT 256
    `, 64).all(input.workspaceKey, allowWorkspace ? 1 : 0, allowSession ? 1 : 0, input.sessionId ?? '')
    ledgerAndReceiptRows = rawLedgerRows
      .map((r) => store.cardFromRow(r))
      .filter((card) => (input.kind === undefined || card.kind === input.kind))
  }

  const rows = noVisibleScopes ? [] : byId([
    ...requiredRows,
    ...store.list({ ...filter, status: 'pinned', limit: 48, includeStatus: true }),
    ...store.list({ ...filter, status: 'open', limit: 48 }),
    ...store.list({ ...filter, limit: 64 }),
    ...queryHits,
    ...ledgerAndReceiptRows,
  ])
  let sessionRetractedSpecs = []
  const activeConstraintLedger = rows.find((r) => r.provenance?.rollingLedger === 'constraints')
  if (Array.isArray(activeConstraintLedger?.provenance?.retractedSpecs)) {
    sessionRetractedSpecs = activeConstraintLedger.provenance.retractedSpecs
  } else if (!noVisibleScopes && typeof store.database === 'function' && input.workspaceKey !== undefined && typeof input.sessionId === 'string' && input.sessionId.length > 0) {
    const supRow = prepareCachedStatement(store.database(), `
      SELECT provenance_json FROM records
      WHERE workspace_key = ? AND scope = 'session' AND session_id = ?
        AND json_valid(provenance_json)
        AND json_extract(provenance_json, '$.rollingLedger') = 'constraints'
      LIMIT 1
    `, 64).get(input.workspaceKey, input.sessionId)
    if (supRow?.provenance_json) {
      try {
        const parsedProv = JSON.parse(supRow.provenance_json)
        if (Array.isArray(parsedProv?.retractedSpecs)) sessionRetractedSpecs = parsedProv.retractedSpecs
      } catch {}
    }
  }

  // Claude retains a second, verbatim copy of each transcript. If its
  // structured projection is present, never inject the withdrawn lines a
  // second time via the raw JSONL or its preview. memory_open keeps the original.
  const filteredTranscripts = new Set()
  if (sessionRetractedSpecs.length) {
    for (const row of rows) {
      const boundary = row.provenance?.compactionBoundary
      if (row.scope === 'session' && row.sessionId === input.sessionId
          && row.provenance?.source === 'claude-precompact-continuity' && boundary?.sha256
          && sessionRetractedSpecs.some(spec => spec?.epoch >= boundary.epoch)) {
        filteredTranscripts.add(boundary.sha256)
      }
    }
  }

  const pinnedIds = new Set(Array.isArray(input.pinnedIds) ? input.pinnedIds : rows.filter((row) => row.status === 'pinned').map((row) => row.id))
  const requiredPrefixSet = new Set(requiredIds.map((id) => String(id).split(':')[0]))
  const queryHitIdSet = new Set(queryHits.map((r) => r.id))

  // R2: Single-query batched probe for context_events counts + selective expansion on multi-compaction histories
  let eventCountByRecord = null
  if (input.includeCanonicalEvents !== false && typeof store.listContextEvents === 'function' && typeof store.database === 'function' && rows.length > 0) {
    eventCountByRecord = new Map()
    const chunkSize = 200
    const db = store.database()
    for (let i = 0; i < rows.length; i += chunkSize) {
      const slice = rows.slice(i, i + chunkSize)
      const placeholders = slice.map(() => '?').join(',')
      const cntRows = prepareCachedStatement(db, `SELECT record_id, COUNT(*) AS cnt FROM context_events WHERE record_id IN (${placeholders}) GROUP BY record_id`, 64).all(...slice.map((r) => r.id))
      for (const cr of cntRows) {
        if (Number(cr.cnt) > 0) eventCountByRecord.set(cr.record_id, Number(cr.cnt))
      }
    }
  }

  let selectiveExpandSet = null
  if (eventCountByRecord && eventCountByRecord.size > 4 && queries.length > 0) {
    selectiveExpandSet = new Set()
    const eventRowsByRecency = rows
      .filter((r) => eventCountByRecord.has(r.id))
      .sort((a, b) => Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0))
    for (const r of eventRowsByRecency.slice(0, 2)) selectiveExpandSet.add(r.id)
    for (const r of rows) {
      if (!eventCountByRecord.has(r.id)) continue
      if (pinnedIds.has(r.id) || requiredPrefixSet.has(r.id) || queryHitIdSet.has(r.id) || !r.provenance?.compactionBoundary) {
        selectiveExpandSet.add(r.id)
      }
    }
  }

  const effectiveWorktree = input.worktree
    ? {
        ...input.worktree,
        headCommit: (typeof input.worktree.headCommit === 'string' && input.worktree.headCommit.trim())
          ? input.worktree.headCommit
          : (input.worktree.autoDetectGitHead !== false && input.worktree.cwd ? resolveGitHeadCommitSync(input.worktree.cwd) : undefined),
        digestCache: input.worktree.digestCache instanceof Map ? input.worktree.digestCache : new Map(),
      }
    : null
  const pages = []
  const sources = []
  const loadedRecordsById = new Map()
  const staleReceiptIds = []
  const compactionOmissions = []
  const epistemicCounts = {
    verified_receipt: 0,
    user_constraint: 0,
    design_decision: 0,
    hypothesis_or_plan: 0,
    observation: 0,
  }

  for (const row of rows) {
    if (row.provenance?.compactionBoundary?.unarchivedCount > 0) {
      compactionOmissions.push({
        recordId: row.id,
        compactionId: row.provenance.compactionBoundary.compactionId,
        epoch: row.provenance.compactionBoundary.epoch,
        unarchivedCount: row.provenance.compactionBoundary.unarchivedCount,
        unarchivedItems: row.provenance.compactionBoundary.unarchivedItems ?? [],
      })
    }

    if (row.scope === 'session' && row.sessionId === input.sessionId
        && row.provenance?.source === 'claude-precompact' && filteredTranscripts.has(row.provenance.sha256)) {
      sources.push({ recordId: row.id, source: 'record-card', events: 0 })
      pages.push({
        id: row.id, title: row.title, card: true, sourceId: row.id,
        body: '[Raw transcript retained. Refer to the filtered compaction events for current constraints.]',
        sequence: row.createdAt, createdAt: row.createdAt, pinned: pinnedIds.has(row.id),
      })
      continue
    }

    const hasKnownEvents = eventCountByRecord ? eventCountByRecord.has(row.id) : true
    const shouldExpandEvents = input.includeCanonicalEvents !== false
      && typeof store.listContextEvents === 'function'
      && hasKnownEvents
      && (selectiveExpandSet === null || selectiveExpandSet.has(row.id))

    if (!shouldExpandEvents && selectiveExpandSet !== null && eventCountByRecord?.has(row.id) && row.provenance?.compactionBoundary) {
      // Compact summary card for unqueried older compaction boundaries without disk read or N-turn expansion
      sources.push({ recordId: row.id, source: 'record-summary', events: 0 })
      pages.push({
        id: row.id,
        title: `[card] ${row.title ?? row.id}`,
        summary: row.summary,
        useWhen: row.useWhen,
        body: String(row.summary ?? ''),
        card: true,
        sourceId: row.id,
        sequence: Number(row.createdAt ?? 0),
        createdAt: Number(row.createdAt ?? 0),
        pinned: pinnedIds.has(row.id),
      })
      continue
    }

    const canonical = shouldExpandEvents ? store.listContextEvents(row.id) : []
    if (canonical.length > 0) {
      sources.push({ recordId: row.id, source: 'canonical', events: canonical.length })
      let startLine = 0
      for (const page of eventsToMaterializerPages(canonical)) {
        const cleanBody = scrubRetractedConstraintLines(page.body, row, sessionRetractedSpecs, startLine)
        if (sessionRetractedSpecs.length) startLine += 1 + (page.body.match(/\n/g)?.length ?? 0)
        pages.push({
          ...page,
          ...(cleanBody !== page.body ? { body: cleanBody } : {}),
          createdAt: page.createdAt || row.createdAt,
          id: `${row.id}:${page.id}`,
          recordId: row.id,
          pinned: pinnedIds.has(row.id),
        })
      }
    } else {
      const record = typeof store.get === 'function' ? store.get(row.id) : row
      if (record === undefined) continue
      if (row.workspaceKey !== undefined && record.workspaceKey !== row.workspaceKey) continue
      if (row.scope !== undefined && record.scope !== row.scope) continue
      if (row.sessionId !== undefined && record.sessionId !== row.sessionId) continue
      loadedRecordsById.set(row.id, record)

      const epistemic = classifyRecordEpistemic(record)
      epistemicCounts[epistemic.status] = (epistemicCounts[epistemic.status] ?? 0) + 1
      const freshness = effectiveWorktree ? evaluateWorktreeFreshness(record, effectiveWorktree) : { state: 'not_applicable' }
      if (freshness.state === 'stale_against_worktree' || freshness.state === 'needs_reverification_at_head') {
        staleReceiptIds.push({ id: row.id, state: freshness.state, reason: freshness.reason, changedFiles: freshness.changedFiles ?? [] })
      }
      // Attach explicit badge only when explicit v0.68 epistemic metadata or worktree staleness is active
      // so plain legacy records remain 100% byte-identical for backwards-compatible callers.
      const shouldAnnotateTitle = epistemic.explicit || freshness.state === 'stale_against_worktree' || freshness.state === 'needs_reverification_at_head'
      const badge = shouldAnnotateTitle ? formatEpistemicBadge(epistemic, freshness) : ''

      // The compact record projection must obey the same retractions when
      // the caller explicitly disables canonical event expansion.
      const rawBody = scrubRetractedConstraintLines(String(record.body ?? record.summary ?? ''), row, sessionRetractedSpecs)
      const estimated = Number.isFinite(row.tokens) ? Number(row.tokens) : Math.ceil(rawBody.length / 4)
      const isArchive = estimated > ARCHIVE_CARD_TOKENS && (row.kind === 'episode' || rawBody.includes('<compacted-summary>') || /^L1 归档/.test(String(row.title ?? '')))
      sources.push({ recordId: row.id, source: isArchive ? 'record-card' : record.body === undefined ? 'record-summary' : 'record', events: 0 })
      const baseTitle = isArchive ? `[card] ${row.title ?? row.id}` : row.title
      // R8: Pin invariant project goals & rolling session ledgers to deterministic leading KV-cache slots (1..3)
      const coordRole = record.provenance?.coordination?.projectRole
      const rollingKind = record.provenance?.rollingLedger
      const kvAnchorSlot = coordRole === 'project_goal'
        ? 0.1
        : (rollingKind === 'constraints' ? 0.2 : (rollingKind === 'rejected_options' ? 0.3 : null))
      const pageSeq = kvAnchorSlot ?? Number(row.createdAt ?? 0)
      pages.push({
        id: row.id,
        title: badge ? `${badge} ${baseTitle ?? row.id}` : baseTitle,
        summary: row.summary,
        useWhen: row.useWhen,
        body: isArchive ? archiveCard({ ...row, body: rawBody }, queries.join(' ')) : rawBody,
        card: isArchive,
        sourceId: isArchive ? row.id : undefined,
        sequence: pageSeq,
        createdAt: pageSeq,
        pinned: pinnedIds.has(row.id),
        ...(kvAnchorSlot !== null ? { kvAnchorSlot } : {}),
      })
    }
  }

  const detectedConflicts = findMaterializationConflicts(
    rows,
    (row) => loadedRecordsById.get(row.id)?.body ?? row.summary ?? '',
  )

  const variant = resolveContextVariant(input.variant)
  const runMaterializer = (candPages, extraCoreIds = []) => materializeContext({
    pages: candPages,
    budgetTokens: input.budgetTokens,
    variant: variant.id,
    pinnedIds: candPages.filter((page) => page.pinned === true).map((page) => page.id),
    reserveTokens: input.reserveTokens,
    query: input.query,
    queryAlternatives: queries.slice(1),
    learnedRerank: input.learnedRerank,
    learnedTopK: input.learnedTopK,
    alwaysIncludeIds: [
      ...extraCoreIds,
      ...candPages.filter(page => (input.alwaysIncludeIds ?? []).includes(page.recordId ?? page.id)).map(page => page.id),
    ],
    learnedPageMaxTokens: input.learnedPageMaxTokens,
    retrievedIds: queryHits.map((row) => row.id),
    pageTokenCap: input.pageTokenCap,
    tokenCounter: input.tokenCounter,
    tokenizerName: input.tokenizerName,
    enforceTotalBudget: input.enforceTotalBudget,
    diversify: input.diversify,
  })

  let materialized = runMaterializer(pages)
  const activeConflicts = []

  // W2-2: Never leave a one-sided fragment of an active unresolved conflict!
  if (detectedConflicts.length > 0) {
    let workingPages = [...pages]
    const guardCoreIds = []
    let needsRematerialize = false

    for (const conflict of detectedConflicts) {
      const recIds = conflict.records.map((r) => r.row.id)
      const includedSet = new Set(materialized.includedIds)
      const presentCount = recIds.filter((id) => includedSet.has(id)).length
      const allSidesIncluded = recIds.length >= 2 && presentCount === recIds.length

      if (!allSidesIncluded) {
        needsRematerialize = true
        const guardId = `conflict-guard:${conflict.groupKey}`
        const lines = conflict.records.map(({ row, body }) => {
          const ver = row.provenance?.evidence?.version ?? row.provenance?.coordination?.contractVersion ?? 'unversioned'
          const snippet = String(row.summary || body || '').replace(/\s+/g, ' ').trim().slice(0, 140)
          return `- ${row.id} (${ver}): ${snippet}`
        })
        const tailEdgeSeq = 8_000_000_000_000_000 + activeConflicts.length
        workingPages.push({
          id: guardId,
          title: `[ACTIVE CONFLICT — DO NOT ASSUME SINGLE SIDE] ${conflict.groupKey}`,
          summary: `Unresolved conflict across ${recIds.join(', ')} (${conflict.reason})`,
          useWhen: 'reconcile conflicting records against live code/user before acting',
          body: `Unresolved conflict (${conflict.reason}) on ${conflict.groupKey}. Verify current source/tests before choosing:\n${lines.join('\n')}`,
          sequence: tailEdgeSeq,
          createdAt: tailEdgeSeq,
          pinned: true,
        })
        guardCoreIds.push(guardId)
      }
      activeConflicts.push({
        groupKey: conflict.groupKey,
        reason: conflict.reason,
        recordIds: recIds,
        bothFullBodiesIncluded: allSidesIncluded,
        dualGuardId: allSidesIncluded ? null : `conflict-guard:${conflict.groupKey}`,
      })
    }

    if (needsRematerialize) {
      let remat = runMaterializer(workingPages, guardCoreIds)
      // Safety net under strict enforceTotalBudget: if a guard could not fit AND only 1 side of its
      // conflict was packed, evict that solitary side so single-sided silent clipping is impossible!
      const incAfter = new Set(remat.includedIds)
      const solitaryDropIds = new Set()
      for (const cInfo of activeConflicts) {
        if (cInfo.dualGuardId && !incAfter.has(cInfo.dualGuardId)) {
          const present = cInfo.recordIds.filter((id) => incAfter.has(id))
          if (present.length > 0 && present.length < cInfo.recordIds.length) {
            for (const pid of present) solitaryDropIds.add(pid)
          }
        }
      }
      if (solitaryDropIds.size > 0) {
        workingPages = workingPages.filter((p) => !solitaryDropIds.has(p.id) && !solitaryDropIds.has(p.recordId))
        remat = runMaterializer(workingPages, guardCoreIds)
      }
      materialized = remat
    }
  }

  const anchorIds = pages.filter((p) => p.kvAnchorSlot !== undefined && materialized.includedIds.includes(p.id))
    .sort((a, b) => a.kvAnchorSlot - b.kvAnchorSlot)
    .map((p) => p.id)
  let leadingAnchorChars = 0
  let leadingAnchorHash = null
  if (anchorIds.length > 0 && typeof materialized.text === 'string') {
    const timelineMarker = '\n\n### context page '
    const firstTimelineIdx = materialized.text.indexOf(timelineMarker)
    if (firstTimelineIdx >= 0) {
      const timelinePart = materialized.text.slice(firstTimelineIdx + 2)
      // Extract contiguous leading anchor sections from timelinePart
      const sections = timelinePart.split('\n\n### context page ')
      const kept = []
      for (let i = 0; i < sections.length; i += 1) {
        const sec = i === 0 ? sections[0] : `### context page ${sections[i]}`
        const matchId = anchorIds[i]
        if (matchId && sec.startsWith(`### context page ${matchId}\n`)) {
          kept.push(sec)
        } else {
          break
        }
      }
      if (kept.length > 0) {
        const anchorBlock = kept.join('\n\n')
        leadingAnchorChars = Buffer.byteLength(anchorBlock, 'utf8')
        leadingAnchorHash = sha256Hex(anchorBlock).slice(0, 16)
      }
    }
  }

  return {
    ...materialized,
    kvAnchorIds: anchorIds,
    leadingAnchorBytes: leadingAnchorChars,
    leadingAnchorHash,
    unavailableIds: requiredIds.filter(id => !rows.some(row => row.id === id)),
    sources,
    pages: pages.length,
    pager: CONTEXT_PAGER_VERSION,
    activeConflicts,
    staleReceipts: staleReceiptIds,
    compactionOmissions,
    epistemicCounts,
  }
}
