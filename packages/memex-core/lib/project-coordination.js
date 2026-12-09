/**
 * Project-shared (`L3`) multi-conversation coordination contract:
 *   1. Structured L2 -> L3 promotion guard (blocks sensitive spans & prevents
 *      unverified hypotheses from masquerading as confirmed L3 contracts/milestones)
 *   2. Optimistic `topicKey` supersession & concurrent divergence detection
 *      (prevents silent stale overwrites across parallel conversations)
 *   3. Millisecond `sinceRevision` incremental delta feed (`syncProjectDelta`)
 *
 * Grounded in `docs/context-goals.zh-CN.md` §4 (Goal 3: multi-conversation
 * project collaboration efficiency).
 *
 * @module @qiuxu/memex-core/project-coordination
 */
import { closeSync, existsSync, mkdirSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { containsSensitive } from '../index.js'
import { EPISTEMIC_STATUSES, normalizeEpistemicProvenance } from './epistemic-contract.js'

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

/**
 * Find active (non-superseded) L3 records sharing the same `coordination.topicKey`.
 */
const COORD_STMT_CACHE = new WeakMap()

function cachedStmt(db, sql) {
  let map = COORD_STMT_CACHE.get(db)
  if (!map) {
    map = new Map()
    COORD_STMT_CACHE.set(db, map)
  }
  let stmt = map.get(sql)
  if (!stmt) {
    stmt = db.prepare(sql)
    map.set(sql, stmt)
  }
  return stmt
}

export function findActiveTopicRecords(store, { workspaceKey, topicKey }) {
  if (!topicKey) return []
  const db = store.database()
  const rows = cachedStmt(db, `
    SELECT * FROM records
    WHERE workspace_key = ?
      AND scope = 'workspace'
      AND status != 'superseded'
      AND (CASE WHEN json_valid(provenance_json) THEN json_extract(provenance_json, '$.coordination.topicKey') ELSE NULL END) = ?
    ORDER BY revision ASC
  `).all(workspaceKey, topicKey)
  return rows.map((row) => store.cardFromRow(row))
}

/**
 * Write a structured L3 project-shared record with optimistic `topicKey`
 * supersession and concurrent divergence detection across conversations.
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
} = {}) {
  if (!engine?.scopes?.includes('workspace')) {
    throw new Error('memory: L3 (workspace scope) is not enabled on this engine')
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

  const explicitSupersedes = Array.isArray(supersedes)
    ? supersedes.map(String).filter(Boolean)
    : (typeof supersedes === 'string' && supersedes ? [supersedes] : [])
  const supersedeSet = new Set(explicitSupersedes)

  const activePeers = validated.topicKey
    ? findActiveTopicRecords(engine.store, { workspaceKey: engine.workspaceKey, topicKey: validated.topicKey })
    : []
  const maxPeerRevision = activePeers.reduce((m, r) => Math.max(m, Number(r.revision ?? 0)), 0)

  // Detect concurrent unsuperseded peers with differing content!
  const unsupersededPeers = activePeers.filter((peer) => peer.id !== id && !supersedeSet.has(peer.id))
  const staleRevisionMismatch = expectedTopicRevision !== undefined && maxPeerRevision > Number(expectedTopicRevision)

  const normBody = String(body ?? '').trim()
  const divergingPeers = []
  for (const peer of unsupersededPeers) {
    const fullPeer = engine.store.get(peer.id, { workspaceKey: engine.workspaceKey, scopes: ['workspace'] })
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

  // Mark explicitly superseded predecessors as 'superseded' when no stale revision mismatch blocked it
  const actuallySuperseded = []
  if (!staleRevisionMismatch) {
    for (const supId of supersedeSet) {
      const target = engine.store.get(supId, { workspaceKey: engine.workspaceKey, scopes: ['workspace'] })
      if (target && target.status !== 'superseded') {
        engine.store.setStatus(supId, 'superseded', { workspaceKey: engine.workspaceKey, scopes: ['workspace'] })
        actuallySuperseded.push(supId)
      }
    }
  }

  const conflictPeerIds = hasConflict
    ? [...new Set([...divergingPeers.map((p) => p.id), ...(staleRevisionMismatch ? activePeers.map((p) => p.id) : [])])]
    : []

  // Flag existing diverging peers so their authors & future materializations see both sides!
  if (conflictPeerIds.length > 0) {
    for (const pid of conflictPeerIds) {
      const peerRec = engine.store.get(pid, { workspaceKey: engine.workspaceKey, scopes: ['workspace'] })
      if (peerRec && peerRec.status !== 'superseded') {
        engine.store.write({
          ...peerRec,
          workspaceKey: engine.workspaceKey,
          workspace: engine.cwd,
          scope: 'workspace',
          provenance: {
            ...peerRec.provenance,
            conflictFlagged: true,
            conflictUnresolved: true,
          },
        })
      }
    }
  }

  const kind = ROLE_DEFAULT_KIND[validated.projectRole] ?? 'decision'
  const card = engine.store.write({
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

  // R7: Detect cross-topic overlapping modulePaths on active interface_contracts
  const overlappingModuleContracts = []
  if (validated.projectRole === 'interface_contract' && validated.modulePaths.length > 0) {
    const myPathSet = new Set(validated.modulePaths)
    const db = engine.store.database()
    const otherContracts = cachedStmt(db, `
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
 * Explicitly resolve a multi-branch L3 topic conflict (`v2a + v2b -> v3`).
 * Verifies that `resolvesRecordIds` covers ALL currently active records on
 * `topicKey` so no concurrent branch is silently left behind, marks all parent
 * branches `superseded`, and publishes the reconciled specification cleanly.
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
} = {}) {
  if (!engine?.scopes?.includes('workspace')) {
    throw new Error('memory: L3 (workspace scope) is not enabled on this engine')
  }
  if (typeof topicKey !== 'string' || !topicKey.trim()) {
    throw new TypeError('memory: resolveProjectConflict requires a non-empty topicKey')
  }
  const resolvedSet = new Set(Array.isArray(resolvesRecordIds) ? resolvesRecordIds.map(String).filter(Boolean) : [])
  const activePeers = findActiveTopicRecords(engine.store, { workspaceKey: engine.workspaceKey, topicKey: topicKey.trim() })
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
  const published = writeProjectSharedRecord(engine, {
    projectRole,
    topicKey: topicKey.trim(),
    contractVersion,
    modulePaths,
    title,
    summary,
    useWhen,
    body,
    epistemicStatus,
    receipt,
    supersedes: activePeers.map((p) => p.id),
    expectedTopicRevision: maxPeerRevision,
    onConflict: 'reject',
  })
  return {
    ...published,
    resolvedRecordIds: activePeers.map((p) => p.id),
  }
}

/**
 * Promote an existing `L2` (`scope: 'session'`) record into `L3`
 * (`scope: 'workspace'`) under explicit project role & epistemic validation.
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
} = {}) {
  const src = engine.store.get(sourceRecordId, engine.visibilityFilter())
  if (!src) {
    throw new Error(`memory: source record "${sourceRecordId}" not found in visible scope`)
  }
  const res = writeProjectSharedRecord(engine, {
    projectRole,
    topicKey,
    contractVersion,
    modulePaths,
    title: src.title,
    summary: src.summary,
    useWhen: src.useWhen,
    body: src.body,
    epistemicStatus: src.provenance?.epistemicStatus,
    receipt: src.provenance?.receipt,
    evidence: src.provenance?.evidence,
    supersedes,
    expectedTopicRevision,
    onConflict,
    tags: src.tags,
  })
  return {
    ...res,
    promotedFromSessionId: src.sessionId,
    promotedFromRecordId: src.id,
  }
}

/**
 * Millisecond incremental delta feed for multi-conversation `L3` coordination.
 * Returns all `scope = 'workspace'` changes with `revision > sinceRevision`,
 * grouped by project role and surfacing any active cross-conversation conflicts.
 */
export function syncProjectDelta(store, {
  workspaceKey,
  sinceRevision = 0,
  excludeAuthorSession,
  limit = 100,
} = {}) {
  if (!Number.isSafeInteger(sinceRevision) || sinceRevision < 0) {
    throw new TypeError('memory: sinceRevision must be a non-negative integer')
  }
  const db = store.database()
  const maxRow = cachedStmt(db, `
    SELECT COALESCE(MAX(revision), 0) AS maxRev
    FROM records
    WHERE workspace_key = ? AND scope = 'workspace'
  `).get(workspaceKey)
  const cursorRevision = Number(maxRow?.maxRev ?? 0)

  const clampedLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)))
  const rawRows = cachedStmt(db, `
    SELECT * FROM records
    WHERE workspace_key = ?
      AND scope = 'workspace'
      AND revision > ?
    ORDER BY revision ASC
    LIMIT ?
  `).all(workspaceKey, sinceRevision, clampedLimit)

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

  for (const row of rawRows) {
    const card = store.cardFromRow(row)
    const author = card.provenance?.coordination?.authorSession
    if (excludeAuthorSession && author === excludeAuthorSession && !card.provenance?.conflictFlagged) {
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

  // Also scan any currently unresolved active conflicts across L3 even if one side preceded sinceRevision
  const conflictRows = cachedStmt(db, `
    SELECT * FROM records
    WHERE workspace_key = ?
      AND scope = 'workspace'
      AND status != 'superseded'
      AND json_valid(provenance_json)
      AND json_extract(provenance_json, '$.conflictUnresolved') = 1
    ORDER BY revision ASC
    LIMIT 64
  `).all(workspaceKey)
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
    sinceRevision,
    cursorRevision,
    hasChanges: changes.length > 0,
    truncated: rawRows.length >= clampedLimit && Number(rawRows.at(-1)?.revision ?? cursorRevision) < cursorRevision,
    changesCount: changes.length,
    changes,
    byRole,
    unclaimedHandoffs,
    supersededIds,
    activeConflicts: [...activeConflictsMap.values()],
  }
}

const CLAIM_SLEEP = new Int32Array(new SharedArrayBuffer(4))

function withWorkspaceClaimLock(root, workspaceKey, fn) {
  const dir = join(root, 'sessions', String(workspaceKey))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lockPath = join(dir, 'l3-handoff-claim.lock')
  const deadline = Date.now() + 3000
  let fd = null
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx', 0o600)
      writeFileSync(fd, `${process.pid}\n`)
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 5000) {
          rmSync(lockPath, { force: true })
          continue
        }
      } catch {}
      if (Date.now() >= deadline) {
        rmSync(lockPath, { force: true })
        continue
      }
      Atomics.wait(CLAIM_SLEEP, 0, 0, 4)
    }
  }
  try {
    return fn()
  } finally {
    try { closeSync(fd) } catch {}
    rmSync(lockPath, { force: true })
  }
}

/**
 * Atomically claim an open `L3` `handoff_blocker` for `engine.sessionId` so
 * parallel conversations never duplicate work on the same handoff task (R9).
 */
export function claimProjectHandoff(engine, {
  handoffRecordId,
  claimNote,
} = {}) {
  if (!engine?.scopes?.includes('workspace')) {
    throw new Error('memory: L3 (workspace scope) is not enabled on this engine')
  }
  if (typeof handoffRecordId !== 'string' || !handoffRecordId.trim()) {
    throw new TypeError('memory: claimProjectHandoff requires a non-empty handoffRecordId')
  }
  const claimer = typeof engine.sessionId === 'string' && engine.sessionId.trim()
    ? engine.sessionId.trim()
    : 'unknown-session'

  return withWorkspaceClaimLock(engine.root, engine.workspaceKey, () => {
    const rec = engine.store.get(handoffRecordId.trim(), { workspaceKey: engine.workspaceKey, scopes: ['workspace'] })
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

    const updated = engine.store.write({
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
          ...(typeof claimNote === 'string' && claimNote.trim() ? { claimNote: claimNote.trim().slice(0, 300) } : {}),
        },
      },
    })
    return {
      record: updated,
      claimedBySession: claimer,
      alreadyOwnedByCaller: existingClaimer === claimer,
    }
  })
}

