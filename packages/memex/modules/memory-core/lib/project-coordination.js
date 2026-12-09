/**
 * Project-shared (`L3`) multi-conversation coordination contract:
 *   1. Structured L2 -> L3 promotion guard (blocks sensitive spans & prevents
 *      unverified hypotheses from masquerading as confirmed L3 contracts/milestones)
 *   2. Operation-atomic optimistic `topicKey` supersession & concurrent
 *      divergence detection / conflict resolution (`store.transactRecords`)
 *   3. Snapshot-consistent `(revision, id)` composite-cursor incremental delta
 *      feed (`syncProjectDelta`, `current_state_convergence`)
 *   4. Transaction-level CAS handoff claiming (`claimProjectHandoff`)
 *
 * Grounded in `docs/context-goals.zh-CN.md` §4 (Goal 3: multi-conversation
 * project collaboration efficiency).
 *
 * @module @qiuxu/memex-core/project-coordination
 */
import { containsSensitive } from '../index.js'
import { EPISTEMIC_STATUSES, normalizeEpistemicProvenance } from './epistemic-contract.js'
import { prepareCachedStatement, sha256Hex } from './runtime-primitives.js'

export const PROJECT_COORDINATION_ROLES = Object.freeze([
  'project_goal',
  'interface_contract',
  'verified_milestone',
  'failed_attempt',
  'handoff_blocker',
])

const ROLE_DEFAULT_KIND = Object.freeze({
  project_goal: 'decision',
  interface_contract: 'decision',
  verified_milestone: 'artifact',
  failed_attempt: 'incident',
  handoff_blocker: 'open-thread',
})

const ROLE_DEFAULT_EPISTEMIC = Object.freeze({
  project_goal: 'user_constraint',
  interface_contract: 'design_decision',
  verified_milestone: 'verified_receipt',
  failed_attempt: 'observation',
  handoff_blocker: 'hypothesis_or_plan',
})

/**
 * Validate L3 project coordination metadata and enforce epistemic & privacy
 * boundaries before writing to workspace-shared `L3`.
 */
export function validateProjectCoordinationInput({
  projectRole,
  topicKey,
  modulePaths,
  authorSession,
  epistemicStatus,
  receipt,
  body,
  title,
}) {
  if (!PROJECT_COORDINATION_ROLES.includes(projectRole)) {
    throw new TypeError(`memory: projectRole must be one of ${PROJECT_COORDINATION_ROLES.join(', ')}`)
  }
  const fullText = `${title ?? ''}\n${body ?? ''}`
  if (containsSensitive(fullText)) {
    const err = new Error('memory: sensitive credentials or private keys cannot be promoted to workspace-shared L3')
    err.code = 'MEMEX_SENSITIVE_L3_REJECTED'
    throw err
  }
  const effEpistemic = epistemicStatus ?? ROLE_DEFAULT_EPISTEMIC[projectRole]
  if (!EPISTEMIC_STATUSES.includes(effEpistemic)) {
    throw new TypeError(`memory: invalid epistemicStatus "${effEpistemic}"`)
  }
  // Unverified hypotheses must NEVER enter L3 as confirmed goals, contracts, or milestones!
  if (
    effEpistemic === 'hypothesis_or_plan'
    && (projectRole === 'project_goal' || projectRole === 'interface_contract' || projectRole === 'verified_milestone')
  ) {
    const err = new Error(`memory: unverified hypothesis_or_plan cannot be written to L3 as ${projectRole}; keep in L2 or share explicitly as handoff_blocker`)
    err.code = 'MEMEX_UNVERIFIED_L3_PROMOTION'
    throw err
  }
  if (projectRole === 'verified_milestone' && effEpistemic !== 'verified_receipt') {
    throw new TypeError('memory: verified_milestone in L3 requires epistemicStatus="verified_receipt" with an execution/commit receipt')
  }
  const normTopic = typeof topicKey === 'string' && topicKey.trim() ? topicKey.trim() : undefined
  if (projectRole === 'interface_contract' && !normTopic) {
    throw new TypeError('memory: interface_contract requires a non-empty topicKey (e.g. "api:auth-session" or "module:store")')
  }
  const normModules = Array.isArray(modulePaths)
    ? modulePaths.filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim())
    : []

  const normProv = normalizeEpistemicProvenance({
    epistemicStatus: effEpistemic,
    ...(receipt !== undefined ? { receipt } : {}),
  })

  return {
    projectRole,
    topicKey: normTopic,
    modulePaths: normModules,
    authorSession: typeof authorSession === 'string' && authorSession.trim() ? authorSession.trim() : 'unknown-session',
    epistemicStatus: normProv.epistemicStatus,
    receipt: normProv.receipt,
  }
}

const cachedStmt = (db, sql) => prepareCachedStatement(db, sql, 64)

/**
 * Find active (non-superseded) L3 records sharing the same `coordination.topicKey`.
 */
export function findActiveTopicRecords(store, { workspaceKey, topicKey }) {
  if (!topicKey) return []
  const db = store.database()
  const rows = cachedStmt(db, `
    SELECT * FROM records
    WHERE workspace_key = ?
      AND scope = 'workspace'
      AND status != 'superseded'
      AND (CASE WHEN json_valid(provenance_json) THEN json_extract(provenance_json, '$.coordination.topicKey') ELSE NULL END) = ?
    ORDER BY revision ASC, id ASC
  `).all(workspaceKey, topicKey)
  return rows.map((row) => store.cardFromRow(row))
}

function executeProjectPublishInTx(engine, tx, validated, {
  id,
  contractVersion,
  title,
  summary,
  useWhen,
  body,
  evidence,
  supersedes = [],
  expectedTopicRevision,
  onConflict = 'flag',
  tags = {},
}) {
  const explicitSupersedes = Array.isArray(supersedes)
    ? supersedes.map(String).filter(Boolean)
    : (typeof supersedes === 'string' && supersedes ? [supersedes] : [])
  const supersedeSet = new Set(explicitSupersedes)

  const activePeers = validated.topicKey
    ? findActiveTopicRecords(engine.store, { workspaceKey: engine.workspaceKey, topicKey: validated.topicKey })
    : []
  const maxPeerRevision = activePeers.reduce((m, r) => Math.max(m, Number(r.revision ?? 0)), 0)

  // Detect concurrent unsuperseded peers with differing content inside BEGIN IMMEDIATE!
  const unsupersededPeers = activePeers.filter((peer) => peer.id !== id && !supersedeSet.has(peer.id))
  const staleRevisionMismatch = expectedTopicRevision !== undefined && maxPeerRevision > Number(expectedTopicRevision)

  const normBody = String(body ?? '').trim()
  const divergingPeers = []
  for (const peer of unsupersededPeers) {
    const fullPeer = tx.get(peer.id, { workspaceKey: engine.workspaceKey, scopes: ['workspace'] })
    if (String(fullPeer?.body ?? '').trim() !== normBody) {
      divergingPeers.push(fullPeer ?? peer)
    }
  }

  const hasConflict = staleRevisionMismatch || divergingPeers.length > 0
  if (hasConflict && onConflict === 'reject') {
    const err = new Error(
      `memory: concurrent L3 update conflict on topic "${validated.topicKey}" (expectedRevision=${expectedTopicRevision ?? 'none'}, currentMaxRevision=${maxPeerRevision}, activePeers=${activePeers.map((p) => p.id).join(',')})`,
    )
    err.code = 'MEMEX_TOPIC_CONFLICT'
    err.competingIds = activePeers.map((p) => p.id)
    err.currentTopicRevision = maxPeerRevision
    throw err
  }

  tx.faultPoint('after_check')

  // Mark explicitly superseded predecessors as 'superseded' when no stale revision mismatch blocked it
  const actuallySuperseded = []
  const actuallySupersededSet = new Set()
  if (!staleRevisionMismatch) {
    for (const supId of supersedeSet) {
      if (id && supId === id) continue
      const target = tx.get(supId, { workspaceKey: engine.workspaceKey, scopes: ['workspace'] })
      if (target && target.status !== 'superseded') {
        tx.setStatus(supId, 'superseded', { workspaceKey: engine.workspaceKey, scopes: ['workspace'] })
        actuallySuperseded.push(supId)
        actuallySupersededSet.add(supId)
      }
    }
  }

  tx.faultPoint('after_parent_supersede')

  const conflictPeerIds = hasConflict
    ? [...new Set([...divergingPeers.map((p) => p.id), ...(staleRevisionMismatch ? activePeers.map((p) => p.id) : [])])]
        .filter((pid) => pid !== id && !actuallySupersededSet.has(pid))
    : []

  // Flag existing diverging peers so their authors & future materializations see both sides!
  if (conflictPeerIds.length > 0) {
    for (const pid of conflictPeerIds) {
      const peerRec = tx.get(pid, { workspaceKey: engine.workspaceKey, scopes: ['workspace'] })
      if (peerRec && peerRec.status !== 'superseded') {
        tx.write({
          ...peerRec,
          workspaceKey: engine.workspaceKey,
          workspace: engine.cwd,
          scope: 'workspace',
          provenance: {
            ...peerRec.provenance,
            conflictFlagged: true,
            conflictUnresolved: true,
          },
        }, {
          expectedPath: peerRec.path,
          expectedRevision: peerRec.revision,
        })
      }
    }
  }

  tx.faultPoint('after_conflict_flag')

  const kind = ROLE_DEFAULT_KIND[validated.projectRole] ?? 'decision'
  const card = tx.write({
    ...(id ? { id } : {}),
    workspaceKey: engine.workspaceKey,
    workspace: engine.cwd,
    scope: 'workspace',
    sessionId: engine.sessionId,
    kind,
    status: validated.projectRole === 'handoff_blocker' ? 'open' : (validated.projectRole === 'project_goal' ? 'pinned' : 'active'),
    trust: validated.epistemicStatus === 'hypothesis_or_plan' ? 'untrusted' : 'trusted',
    title,
    summary: summary ?? String(body ?? '').slice(0, 400),
    useWhen: useWhen ?? `shared L3 ${validated.projectRole}${validated.topicKey ? ` for ${validated.topicKey}` : ''}`,
    body,
    tags: {
      ...tags,
      project_role: [validated.projectRole],
      ...(validated.topicKey ? { topic: [validated.topicKey] } : {}),
    },
    links: {
      ...(actuallySuperseded.length > 0 ? { supersedes: actuallySuperseded } : {}),
      ...(conflictPeerIds.length > 0 ? { conflictsWith: conflictPeerIds } : {}),
    },
    provenance: {
      agent: engine.agent,
      model: engine.modelId || engine.profile?.id,
      epistemicStatus: validated.epistemicStatus,
      ...(validated.receipt ? { receipt: validated.receipt } : {}),
      ...(evidence ? { evidence } : {}),
      ...(conflictPeerIds.length > 0 ? { conflictFlagged: true, conflictUnresolved: true } : {}),
      coordination: {
        projectRole: validated.projectRole,
        ...(validated.topicKey ? { topicKey: validated.topicKey } : {}),
        ...(contractVersion ? { contractVersion: String(contractVersion) } : {}),
        modulePaths: validated.modulePaths,
        authorSession: validated.authorSession,
        baseTopicRevision: expectedTopicRevision ?? maxPeerRevision,
      },
    },
  })

  tx.faultPoint('after_new_record_write')

  // R7: Detect cross-topic overlapping modulePaths on active interface_contracts
  const overlappingModuleContracts = []
  if (validated.projectRole === 'interface_contract' && validated.modulePaths.length > 0) {
    const myPathSet = new Set(validated.modulePaths)
    const otherContracts = cachedStmt(tx.db, `
      SELECT * FROM records
      WHERE workspace_key = ?
        AND scope = 'workspace'
        AND status != 'superseded'
        AND id != ?
        AND json_valid(provenance_json)
        AND json_extract(provenance_json, '$.coordination.projectRole') = 'interface_contract'
      ORDER BY revision DESC
      LIMIT 128
    `).all(engine.workspaceKey, card.id)
    for (const row of otherContracts) {
      const otherCard = engine.store.cardFromRow(row)
      const otherTopic = otherCard.provenance?.coordination?.topicKey
      if (otherTopic && otherTopic === validated.topicKey) continue
      const otherPaths = otherCard.provenance?.coordination?.modulePaths
      if (!Array.isArray(otherPaths)) continue
      const sharedPaths = otherPaths.filter((mp) => myPathSet.has(mp))
      if (sharedPaths.length > 0) {
        overlappingModuleContracts.push({
          id: otherCard.id,
          topicKey: otherTopic ?? null,
          title: otherCard.title,
          sharedPaths,
        })
      }
    }
  }

  return {
    record: card,
    supersededIds: actuallySuperseded,
    conflictDetected: conflictPeerIds.length > 0,
    conflictPeerIds,
    overlappingModuleContracts,
  }
}

/**
 * Write a structured L3 project-shared record atomically with optimistic
 * `topicKey` supersession and concurrent divergence detection across processes.
 */
export function writeProjectSharedRecord(engine, {
  id,
  projectRole,
  topicKey,
  contractVersion,
  modulePaths,
  title,
  summary,
  useWhen,
  body,
  epistemicStatus,
  receipt,
  evidence,
  supersedes = [],
  expectedTopicRevision,
  onConflict = 'flag', // 'flag' | 'reject'
  tags = {},
  _faultHook,
  _faultBeforeCommit,
} = {}) {
  if (!engine?.scopes?.includes('workspace')) {
    throw new Error('memory: L3 (workspace scope) is not enabled on this engine')
  }
  if (onConflict !== 'flag' && onConflict !== 'reject') {
    throw new TypeError(`memory: onConflict must be "flag" or "reject" (got "${onConflict}")`)
  }
  const validated = validateProjectCoordinationInput({
    projectRole,
    topicKey,
    modulePaths,
    authorSession: engine.sessionId,
    epistemicStatus,
    receipt,
    body,
    title,
  })

  return engine.store.transactRecords(
    (tx) => executeProjectPublishInTx(engine, tx, validated, {
      id,
      contractVersion,
      title,
      summary,
      useWhen,
      body,
      evidence,
      supersedes,
      expectedTopicRevision,
      onConflict,
      tags,
    }),
    { _faultHook, _faultBeforeCommit },
  )
}

/**
 * Atomically resolve a multi-branch L3 topic conflict (`v2a + v2b -> v3`).
 * Re-reads active branches AFTER acquiring the SQLite `BEGIN IMMEDIATE` write
 * transaction lock so a concurrently inserted 3rd branch can never be silently
 * dropped or partially superseded.
 */
export function resolveProjectConflict(engine, {
  topicKey,
  resolvesRecordIds,
  projectRole = 'interface_contract',
  contractVersion,
  modulePaths,
  title,
  summary,
  useWhen,
  body,
  epistemicStatus,
  receipt,
  _faultHook,
  _faultBeforeCommit,
} = {}) {
  if (!engine?.scopes?.includes('workspace')) {
    throw new Error('memory: L3 (workspace scope) is not enabled on this engine')
  }
  if (typeof topicKey !== 'string' || !topicKey.trim()) {
    throw new TypeError('memory: resolveProjectConflict requires a non-empty topicKey')
  }
  const normTopic = topicKey.trim()
  const validated = validateProjectCoordinationInput({
    projectRole,
    topicKey: normTopic,
    modulePaths,
    authorSession: engine.sessionId,
    epistemicStatus,
    receipt,
    body,
    title,
  })
  const resolvedSet = new Set(Array.isArray(resolvesRecordIds) ? resolvesRecordIds.map(String).filter(Boolean) : [])

  return engine.store.transactRecords((tx) => {
    const activePeers = findActiveTopicRecords(engine.store, {
      workspaceKey: engine.workspaceKey,
      topicKey: normTopic,
    })
    if (activePeers.length === 0) {
      throw new Error(`memory: no active L3 records found on topic "${topicKey}" to resolve`)
    }
    const missingPeers = activePeers.filter((p) => !resolvedSet.has(p.id)).map((p) => p.id)
    if (missingPeers.length > 0) {
      const err = new Error(`memory: incomplete conflict resolution on topic "${topicKey}"; missing active competing record(s): ${missingPeers.join(', ')}`)
      err.code = 'MEMEX_INCOMPLETE_CONFLICT_RESOLUTION'
      err.missingRecordIds = missingPeers
      throw err
    }
    const maxPeerRevision = activePeers.reduce((m, r) => Math.max(m, Number(r.revision ?? 0)), 0)
    const activeIds = activePeers.map((p) => p.id)
    const published = executeProjectPublishInTx(engine, tx, validated, {
      contractVersion,
      title,
      summary,
      useWhen,
      body,
      supersedes: activeIds,
      expectedTopicRevision: maxPeerRevision,
      onConflict: 'reject',
      tags: {},
    })
    return {
      ...published,
      resolvedRecordIds: activeIds,
    }
  }, { _faultHook, _faultBeforeCommit })
}

/**
 * Promote an existing `L2` (`scope: 'session'`) record into `L3`
 * (`scope: 'workspace'`) atomically under explicit project role & epistemic
 * validation.
 */
export function promoteSessionRecordToProject(engine, {
  sourceRecordId,
  projectRole,
  topicKey,
  contractVersion,
  modulePaths,
  supersedes = [],
  expectedTopicRevision,
  onConflict = 'flag',
  _faultHook,
  _faultBeforeCommit,
} = {}) {
  if (!engine?.scopes?.includes('workspace')) {
    throw new Error('memory: L3 (workspace scope) is not enabled on this engine')
  }
  if (onConflict !== 'flag' && onConflict !== 'reject') {
    throw new TypeError(`memory: onConflict must be "flag" or "reject" (got "${onConflict}")`)
  }
  return engine.store.transactRecords((tx) => {
    const src = tx.get(sourceRecordId, engine.visibilityFilter())
    if (!src) {
      throw new Error(`memory: source record "${sourceRecordId}" not found in visible scope`)
    }
    const validated = validateProjectCoordinationInput({
      projectRole,
      topicKey,
      modulePaths,
      authorSession: engine.sessionId,
      epistemicStatus: src.provenance?.epistemicStatus,
      receipt: src.provenance?.receipt,
      body: src.body,
      title: src.title,
    })
    const published = executeProjectPublishInTx(engine, tx, validated, {
      contractVersion,
      title: src.title,
      summary: src.summary,
      useWhen: src.useWhen,
      body: src.body,
      evidence: src.provenance?.evidence,
      supersedes,
      expectedTopicRevision,
      onConflict,
      tags: src.tags,
    })
    return {
      ...published,
      promotedFromSessionId: src.sessionId,
      promotedFromRecordId: src.id,
    }
  }, { _faultHook, _faultBeforeCommit })
}

function computeDeltaFilterSignature({ workspaceKey, excludeAuthorSession }) {
  const normExclude = typeof excludeAuthorSession === 'string' && excludeAuthorSession.trim()
    ? excludeAuthorSession.trim()
    : null
  return sha256Hex(JSON.stringify({
    workspaceKey: String(workspaceKey ?? ''),
    excludeAuthorSession: normExclude,
  })).slice(0, 16)
}

function parseDeltaCursorInput(cursor) {
  if (typeof cursor === 'string') {
    const trimmed = cursor.trim()
    if (!trimmed) {
      const err = new TypeError('memory: cursor string must be non-empty')
      err.code = 'MEMEX_INVALID_CURSOR'
      throw err
    }
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      try {
        parsed = JSON.parse(Buffer.from(trimmed, 'base64url').toString('utf8'))
      } catch {
        const err = new TypeError('memory: malformed delta cursor string')
        err.code = 'MEMEX_INVALID_CURSOR'
        throw err
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new TypeError('memory: decoded delta cursor must be an object')
      err.code = 'MEMEX_INVALID_CURSOR'
      throw err
    }
    return parsed
  }
  if (typeof cursor === 'object' && cursor !== null && !Array.isArray(cursor)) {
    return cursor
  }
  const err = new TypeError('memory: cursor must be a cursor object, JSON/encoded string, or null')
  err.code = 'MEMEX_INVALID_CURSOR'
  throw err
}

/**
 * Snapshot-consistent incremental delta feed for multi-conversation `L3`
 * coordination (`semantics: "current_state_convergence"`).
 *
 * Uses a single SQLite `BEGIN DEFERRED ... COMMIT` read snapshot and composite
 * `(revision, id)` ordering (`ORDER BY revision ASC, id ASC`) with `LIMIT + 1`
 * lookahead so pagination never skips unreturned rows or stalls on filtered pages.
 */
export function syncProjectDelta(store, {
  workspaceKey,
  sinceRevision = 0,
  afterId,
  cursor,
  includeLegacyZeroRevision = false,
  excludeAuthorSession,
  limit = 100,
} = {}) {
  if (sinceRevision !== undefined && (!Number.isSafeInteger(sinceRevision) || sinceRevision < 0)) {
    throw new TypeError('memory: sinceRevision must be a non-negative integer')
  }
  if (afterId !== undefined && afterId !== null && typeof afterId !== 'string') {
    throw new TypeError('memory: afterId must be a string')
  }
  if (includeLegacyZeroRevision !== undefined && typeof includeLegacyZeroRevision !== 'boolean') {
    throw new TypeError('memory: includeLegacyZeroRevision must be a boolean')
  }

  const normExcludeAuthor = typeof excludeAuthorSession === 'string' && excludeAuthorSession.trim()
    ? excludeAuthorSession.trim()
    : undefined
  const filterSignature = computeDeltaFilterSignature({
    workspaceKey,
    excludeAuthorSession: normExcludeAuthor,
  })

  let effSinceRev = sinceRevision ?? 0
  let effAfterId = null
  let useCompositeCursor = false
  let scanLegacyZero = false

  if (cursor !== undefined && cursor !== null) {
    const cursorObj = parseDeltaCursorInput(cursor)
    if (!Number.isSafeInteger(cursorObj.revision) || cursorObj.revision < 0) {
      const err = new TypeError('memory: cursor.revision must be a non-negative integer')
      err.code = 'MEMEX_INVALID_CURSOR'
      throw err
    }
    if (cursorObj.afterId !== undefined && cursorObj.afterId !== null && typeof cursorObj.afterId !== 'string') {
      const err = new TypeError('memory: cursor.afterId must be a string')
      err.code = 'MEMEX_INVALID_CURSOR'
      throw err
    }
    if (
      cursorObj.filterSignature !== undefined
      && cursorObj.filterSignature !== null
      && cursorObj.filterSignature !== filterSignature
    ) {
      const err = new Error('memory: cursor filterSignature does not match current query filter (workspaceKey / excludeAuthorSession)')
      err.code = 'MEMEX_CURSOR_FILTER_MISMATCH'
      throw err
    }
    effSinceRev = cursorObj.revision
    effAfterId = typeof cursorObj.afterId === 'string' ? cursorObj.afterId : ''
    useCompositeCursor = true
  } else if (typeof afterId === 'string') {
    effAfterId = afterId
    useCompositeCursor = true
  } else if (includeLegacyZeroRevision === true && effSinceRev === 0) {
    effAfterId = ''
    scanLegacyZero = true
  }

  const clampedLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)))
  const db = store.database()

  const startedReadTx = !db.isTransaction
  if (startedReadTx) db.exec('BEGIN DEFERRED')

  let highWatermarkRevision = 0
  let rawRows = []
  let conflictRows = []
  let boundaryMaxId = ''

  try {
    const maxRow = cachedStmt(db, `
      SELECT COALESCE(MAX(revision), 0) AS maxRev
      FROM records
      WHERE workspace_key = ? AND scope = 'workspace'
    `).get(workspaceKey)
    highWatermarkRevision = Number(maxRow?.maxRev ?? 0)

    if (useCompositeCursor) {
      rawRows = cachedStmt(db, `
        SELECT * FROM records
        WHERE workspace_key = ?
          AND scope = 'workspace'
          AND (revision > ? OR (revision = ? AND id > ?))
        ORDER BY revision ASC, id ASC
        LIMIT ?
      `).all(workspaceKey, effSinceRev, effSinceRev, effAfterId, clampedLimit + 1)
    } else if (scanLegacyZero) {
      rawRows = cachedStmt(db, `
        SELECT * FROM records
        WHERE workspace_key = ?
          AND scope = 'workspace'
          AND revision >= 0
        ORDER BY revision ASC, id ASC
        LIMIT ?
      `).all(workspaceKey, clampedLimit + 1)
    } else {
      rawRows = cachedStmt(db, `
        SELECT * FROM records
        WHERE workspace_key = ?
          AND scope = 'workspace'
          AND revision > ?
        ORDER BY revision ASC, id ASC
        LIMIT ?
      `).all(workspaceKey, effSinceRev, clampedLimit + 1)
    }

    if (rawRows.length === 0 && effAfterId === null) {
      const targetRev = Math.max(effSinceRev, highWatermarkRevision)
      const boundaryRow = cachedStmt(db, `
        SELECT COALESCE(MAX(id), '') AS maxId
        FROM records
        WHERE workspace_key = ? AND scope = 'workspace' AND revision = ?
      `).get(workspaceKey, targetRev)
      boundaryMaxId = String(boundaryRow?.maxId ?? '')
    }

    conflictRows = cachedStmt(db, `
      SELECT * FROM records
      WHERE workspace_key = ?
        AND scope = 'workspace'
        AND status != 'superseded'
        AND json_valid(provenance_json)
        AND json_extract(provenance_json, '$.conflictUnresolved') = 1
      ORDER BY revision ASC, id ASC
      LIMIT 64
    `).all(workspaceKey)

    if (startedReadTx) db.exec('COMMIT')
  } catch (err) {
    if (startedReadTx && db.isTransaction) {
      try { db.exec('ROLLBACK') } catch {}
    }
    throw err
  }

  const hasMore = rawRows.length > clampedLimit
  const pageRows = hasMore ? rawRows.slice(0, clampedLimit) : rawRows

  let cursorRevision
  let nextAfterId
  if (pageRows.length > 0) {
    const lastRow = pageRows.at(-1)
    cursorRevision = Number(lastRow.revision ?? 0)
    nextAfterId = String(lastRow.id)
  } else {
    cursorRevision = Math.max(effSinceRev, highWatermarkRevision)
    nextAfterId = effAfterId !== null ? effAfterId : boundaryMaxId
  }

  const nextCursor = {
    revision: cursorRevision,
    afterId: nextAfterId,
    filterSignature,
  }

  const changes = []
  const byRole = {
    project_goal: [],
    interface_contract: [],
    verified_milestone: [],
    failed_attempt: [],
    handoff_blocker: [],
    other: [],
  }
  const supersededIds = []
  const activeConflictsMap = new Map()

  for (const row of pageRows) {
    const card = store.cardFromRow(row)
    const author = card.provenance?.coordination?.authorSession
    if (normExcludeAuthor && author === normExcludeAuthor && !card.provenance?.conflictFlagged) {
      continue
    }
    changes.push(card)
    if (card.status === 'superseded') {
      supersededIds.push(card.id)
      continue
    }
    const role = card.provenance?.coordination?.projectRole
    if (role && byRole[role]) byRole[role].push(card)
    else byRole.other.push(card)

    if (card.provenance?.conflictFlagged || card.provenance?.conflictUnresolved) {
      const tKey = card.provenance?.coordination?.topicKey ?? card.id
      const entry = activeConflictsMap.get(tKey) ?? { topicKey: tKey, recordIds: [], titles: [] }
      if (!entry.recordIds.includes(card.id)) {
        entry.recordIds.push(card.id)
        entry.titles.push(card.title)
      }
      activeConflictsMap.set(tKey, entry)
    }
  }

  for (const row of conflictRows) {
    const card = store.cardFromRow(row)
    const tKey = card.provenance?.coordination?.topicKey ?? card.id
    const entry = activeConflictsMap.get(tKey) ?? { topicKey: tKey, recordIds: [], titles: [] }
    if (!entry.recordIds.includes(card.id)) {
      entry.recordIds.push(card.id)
      entry.titles.push(card.title)
    }
    activeConflictsMap.set(tKey, entry)
  }

  const unclaimedHandoffs = byRole.handoff_blocker.filter(
    (card) => card.status === 'open' && !card.provenance?.coordination?.claimedBySession,
  )

  return {
    workspaceKey,
    sinceRevision: effSinceRev,
    cursorRevision,
    highWatermarkRevision,
    nextCursor,
    hasChanges: changes.length > 0,
    hasMore,
    truncated: hasMore,
    semantics: 'current_state_convergence',
    changesCount: changes.length,
    changes,
    byRole,
    unclaimedHandoffs,
    supersededIds,
    activeConflicts: [...activeConflictsMap.values()],
  }
}

/**
 * Atomically claim an open `L3` `handoff_blocker` for `engine.sessionId` inside
 * a SQLite `BEGIN IMMEDIATE` write transaction + `expectedRevision` CAS so
 * parallel processes strictly elect at most one winner without external file locks.
 */
export function claimProjectHandoff(engine, {
  handoffRecordId,
  claimNote,
  _faultHook,
  _faultBeforeCommit,
} = {}) {
  if (!engine?.scopes?.includes('workspace')) {
    throw new Error('memory: L3 (workspace scope) is not enabled on this engine')
  }
  if (typeof handoffRecordId !== 'string' || !handoffRecordId.trim()) {
    throw new TypeError('memory: claimProjectHandoff requires a non-empty handoffRecordId')
  }
  const targetId = handoffRecordId.trim()
  const claimer = typeof engine.sessionId === 'string' && engine.sessionId.trim()
    ? engine.sessionId.trim()
    : 'unknown-session'
  const trimmedNote = typeof claimNote === 'string' && claimNote.trim()
    ? claimNote.trim().slice(0, 300)
    : undefined

  return engine.store.transactRecords((tx) => {
    const rec = tx.get(targetId, { workspaceKey: engine.workspaceKey, scopes: ['workspace'] })
    if (!rec) {
      throw new Error(`memory: handoff record "${handoffRecordId}" not found in workspace L3`)
    }
    if (rec.provenance?.coordination?.projectRole !== 'handoff_blocker') {
      throw new TypeError(`memory: record "${handoffRecordId}" is not a handoff_blocker`)
    }
    if (rec.status === 'superseded' || rec.status === 'resolved') {
      const err = new Error(`memory: handoff "${handoffRecordId}" is already ${rec.status}`)
      err.code = 'MEMEX_HANDOFF_INACTIVE'
      throw err
    }
    const existingClaimer = rec.provenance?.coordination?.claimedBySession
    if (existingClaimer && existingClaimer !== claimer) {
      const err = new Error(`memory: handoff "${handoffRecordId}" is already claimed by session "${existingClaimer}"`)
      err.code = 'MEMEX_HANDOFF_ALREADY_CLAIMED'
      err.claimedBySession = existingClaimer
      throw err
    }

    tx.faultPoint('after_check')

    if (
      existingClaimer === claimer
      && rec.provenance?.coordination?.handoffState === 'claimed'
      && (trimmedNote === undefined || rec.provenance?.coordination?.claimNote === trimmedNote)
    ) {
      return {
        record: rec,
        claimedBySession: claimer,
        alreadyOwnedByCaller: true,
      }
    }

    const updated = tx.write({
      ...rec,
      workspaceKey: engine.workspaceKey,
      workspace: engine.cwd,
      scope: 'workspace',
      provenance: {
        ...rec.provenance,
        coordination: {
          ...rec.provenance.coordination,
          handoffState: 'claimed',
          claimedBySession: claimer,
          ...(trimmedNote !== undefined ? { claimNote: trimmedNote } : {}),
        },
      },
    }, {
      expectedPath: rec.path,
      expectedRevision: rec.revision,
    })

    tx.faultPoint('after_claim_write')

    return {
      record: updated,
      claimedBySession: claimer,
      alreadyOwnedByCaller: existingClaimer === claimer,
    }
  }, { _faultHook, _faultBeforeCommit })
}
