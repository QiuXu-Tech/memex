/**
 * Per-request revision-consistent record body reader with deduplication and
 * bounded verification budgets (T07: 32 unique verification records / 8 MiB).
 *
 * Keyed strictly by `storeIdentity + id + revision + path` (never `updated_at`),
 * re-verifying row revision after reading disk so concurrent updates, hot/cold
 * moves, ABA writes, deletes, or database restores never mix stale metadata with
 * a newer body (or vice versa).
 *
 * @module @qiuxu/memex-core/evidence-reader
 */
import { readFileSync, statSync } from 'node:fs'
import { recordBodyFromFile } from './store.js'

export const DEFAULT_MAX_VERIFICATION_RECORDS = 32
export const DEFAULT_MAX_VERIFICATION_BYTES = 8 * 1024 * 1024
export const DEFAULT_READER_CACHE_BYTES = 8 * 1024 * 1024

export function createEvidenceReader({
  store,
  request = {},
  maxVerificationRecords = DEFAULT_MAX_VERIFICATION_RECORDS,
  maxVerificationBytes = DEFAULT_MAX_VERIFICATION_BYTES,
  cacheBytes = DEFAULT_READER_CACHE_BYTES,
  faultHook,
} = {}) {
  if (!store || typeof store.ensure !== 'function') {
    throw new TypeError('evidence-reader: valid LocalStoreCore instance is required')
  }

  const rowFilter = {
    ...(request.workspaceKey === undefined ? {} : { workspaceKey: request.workspaceKey }),
    ...(request.scopes === undefined ? {} : { scopes: request.scopes }),
    ...(request.scope === undefined ? {} : { scope: request.scope }),
    ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
    includeExpired: true,
    excludeSuperseded: false,
    excludeExpired: false,
  }

  const cache = new Map()
  let retainedCacheBytes = 0
  const verificationSeenIds = new Set()
  let retrievalLogicalBytes = 0
  let verificationLogicalBytes = 0
  let uniqueDiskReads = 0
  let reusedReads = 0
  const readsByRecord = {}
  let closed = false

  let initialIdent = null
  function storeIdentity() {
    store.ensure()
    const id = store.databaseIdentity
    return `${id.dev}:${id.ino}`
  }

  function chargeVerificationQuota(id, byteLen) {
    if (verificationSeenIds.has(id)) return true
    if (verificationSeenIds.size >= maxVerificationRecords) return false
    if (verificationLogicalBytes + byteLen > maxVerificationBytes) return false
    verificationSeenIds.add(id)
    verificationLogicalBytes += byteLen
    return true
  }

  let cachedDbRef = null
  let quickRevStmt = null
  function getQuickRev(id) {
    const db = store.database()
    if (db !== cachedDbRef) {
      cachedDbRef = db
      quickRevStmt = db.prepare('SELECT revision, path FROM records WHERE id = ?')
    }
    return quickRevStmt.get(id)
  }

  function read(id, { phase = 'verification', hintRow = undefined } = {}) {
    if (closed) throw new Error('evidence-reader: reader session is already closed')
    const dbIdent = (initialIdent ??= storeIdentity())

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const row1 = (attempt === 0 && hintRow !== undefined) ? hintRow : store.rowById(id, rowFilter)
      if (row1 === undefined) return { status: 'missing' }
      const rev1 = Number(row1.revision ?? 0)
      const path1 = row1.path
      const cacheKey = `${dbIdent}\0${id}\0${rev1}\0${path1}`

      const cached = cache.get(cacheKey)
      if (cached !== undefined) {
        const quick = getQuickRev(id)
        if (quick === undefined) return { status: 'missing' }
        if (Number(quick.revision ?? 0) !== rev1 || quick.path !== path1) continue
        if (phase === 'verification' && !chargeVerificationQuota(id, cached.rawBytes)) {
          return { status: 'budget_exhausted' }
        }
        reusedReads += 1
        return {
          status: 'ok',
          card: cached.card ?? store.cardFromRow(row1),
          body: cached.body,
          revision: rev1,
        }
      }

      // Precheck file size on disk before allocating buffer when in verification phase
      let fileStat
      try {
        fileStat = statSync(path1)
      } catch (err) {
        const latest = store.rowById(id, rowFilter)
        if (latest === undefined) return { status: 'missing' }
        if (err?.code === 'ENOENT' && (latest.path !== path1 || Number(latest.revision ?? 0) !== rev1)) continue
        return { status: 'unreadable' }
      }

      if (phase === 'verification' && !verificationSeenIds.has(id)) {
        if (verificationSeenIds.size >= maxVerificationRecords || verificationLogicalBytes + fileStat.size > maxVerificationBytes) {
          return { status: 'budget_exhausted' }
        }
      }

      if (typeof faultHook === 'function') {
        faultHook({ id, attempt, row: row1, stage: 'before_file_read' })
      }

      let raw
      try {
        raw = readFileSync(path1, 'utf8')
      } catch (err) {
        const latest = store.rowById(id, rowFilter)
        if (latest === undefined) return { status: 'missing' }
        if (err?.code === 'ENOENT' && (latest.path !== path1 || Number(latest.revision ?? 0) !== rev1)) continue
        return { status: 'unreadable' }
      }

      if (typeof faultHook === 'function') {
        faultHook({ id, attempt, row: row1, stage: 'after_file_read' })
      }

      // Re-verify store identity & row revision after disk read so mixed metadata+body is impossible
      const dbIdentAfter = storeIdentity()
      if (dbIdentAfter !== dbIdent) continue
      const quick2 = getQuickRev(id)
      if (quick2 === undefined) return { status: 'missing' }
      if (Number(quick2.revision ?? 0) !== rev1 || quick2.path !== path1) {
        continue
      }

      const rawBytes = Buffer.byteLength(raw, 'utf8')
      if (phase === 'verification' && !chargeVerificationQuota(id, rawBytes)) {
        return { status: 'budget_exhausted' }
      }
      if (phase === 'retrieval') {
        retrievalLogicalBytes += rawBytes
      }

      uniqueDiskReads += 1
      readsByRecord[id] = (readsByRecord[id] ?? 0) + 1
      const body = recordBodyFromFile(raw)
      const cardObj = store.cardFromRow(row1)

      if (retainedCacheBytes + rawBytes <= cacheBytes) {
        cache.set(cacheKey, { body, rawBytes, card: cardObj })
        retainedCacheBytes += rawBytes
      }

      return {
        status: 'ok',
        card: cardObj,
        body,
        revision: rev1,
      }
    }

    return { status: 'changed' }
  }

  function stats() {
    return {
      uniqueDiskReads,
      reusedReads,
      retrievalLogicalBytes,
      verificationLogicalBytes,
      verificationUniqueRecords: verificationSeenIds.size,
      retainedCacheBytes,
      readsByRecord: { ...readsByRecord },
    }
  }

  function close() {
    cache.clear()
    retainedCacheBytes = 0
    closed = true
  }

  return { read, stats, close }
}
