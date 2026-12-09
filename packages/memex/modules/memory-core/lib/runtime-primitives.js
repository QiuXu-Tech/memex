/**
 * Zero-dependency core runtime primitives shared across Memex packages:
 * SHA-256 digests, PID liveness, SharedArrayBuffer sleep, stale/deadline-safe
 * cross-process file mutex, symlink-safe atomic file writer, and per-DB WeakMap
 * LRU prepared-statement cache.
 *
 * @module @qiuxu/memex-core/runtime-primitives
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4))
const STATEMENT_CACHE = new WeakMap()

function isByteView(value) {
  return Buffer.isBuffer(value)
    || value instanceof Uint8Array
    || (ArrayBuffer.isView(value) && value.constructor?.name === 'Uint8Array')
}

export function sha256Hex(input) {
  if (typeof input === 'string') {
    return createHash('sha256').update(input, 'utf8').digest('hex')
  }
  if (isByteView(input)) {
    return createHash('sha256').update(input).digest('hex')
  }
  throw new TypeError('sha256Hex: expected string, Buffer, or Uint8Array')
}

export function sha256FileSync(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new TypeError('sha256FileSync: filePath must be a non-empty string')
  }
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code !== 'ESRCH'
  }
}

export function sleepSyncMs(ms) {
  const duration = Number(ms)
  if (!Number.isFinite(duration) || duration <= 0) return
  Atomics.wait(SLEEP_ARRAY, 0, 0, duration)
}

function parseLockContent(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || !raw.endsWith('\n')) {
    return { complete: false, pid: null, token: null, createdAt: null }
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return { complete: false, pid: null, token: null, createdAt: null }
  }
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { complete: false, pid: null, token: null, createdAt: null }
      }
      const pid = Number.isSafeInteger(parsed.pid) && parsed.pid > 0 ? parsed.pid : null
      const token = typeof parsed.token === 'string' && parsed.token.length > 0 ? parsed.token : null
      const createdAt = typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt) ? parsed.createdAt : null
      if (pid === null) return { complete: false, pid: null, token, createdAt }
      return { complete: true, pid, token, createdAt }
    } catch {
      return { complete: false, pid: null, token: null, createdAt: null }
    }
  }
  if (/^\d+$/.test(trimmed)) {
    const pid = Number(trimmed)
    if (Number.isSafeInteger(pid) && pid > 0) {
      return { complete: true, pid, token: null, createdAt: null }
    }
  }
  return { complete: false, pid: null, token: null, createdAt: null }
}

function tryReclaimDeadLock(lockPath, expectedIno, effStaleMs) {
  const guardPath = `${lockPath}.reclaim`
  let guardFd = null
  let guardIno = null
  const guardToken = randomUUID()
  try {
    guardFd = openSync(guardPath, 'wx', 0o600)
    writeFileSync(guardFd, `${JSON.stringify({ pid: process.pid, token: guardToken, createdAt: Date.now() })}\n`, 'utf8')
    try { guardIno = fstatSync(guardFd).ino } catch {}
  } catch (err) {
    if (guardFd !== null) {
      try { closeSync(guardFd) } catch {}
    }
    if (err?.code === 'EEXIST') {
      try {
        const gStat = statSync(guardPath)
        const gParsed = parseLockContent(readFileSync(guardPath, 'utf8'))
        const gAge = Math.max(Date.now() - gStat.mtimeMs, gParsed.createdAt !== null ? Date.now() - gParsed.createdAt : 0)
        if (gAge > effStaleMs && ((gParsed.complete && gParsed.pid !== null && !isPidAlive(gParsed.pid)) || !gParsed.complete)) {
          const gTmp = `${guardPath}.dead-${process.pid}-${randomUUID()}.tmp`
          try {
            renameSync(guardPath, gTmp)
            rmSync(gTmp, { force: true })
          } catch {
            try { rmSync(gTmp, { force: true }) } catch {}
          }
        }
      } catch {}
    }
    return false
  }

  const reclaimTmp = `${lockPath}.reclaim-${process.pid}-${randomUUID()}.tmp`
  try {
    const currentStat = statSync(lockPath)
    if (currentStat.ino !== expectedIno) return false
    const currentParsed = parseLockContent(readFileSync(lockPath, 'utf8'))
    if (currentParsed.complete) {
      if (currentParsed.pid === null || isPidAlive(currentParsed.pid)) return false
    } else {
      const ageMs = Date.now() - currentStat.mtimeMs
      if (ageMs <= effStaleMs) return false
    }

    renameSync(lockPath, reclaimTmp)
    const renamedStat = statSync(reclaimTmp)
    const renamedParsed = parseLockContent(readFileSync(reclaimTmp, 'utf8'))
    const confirmedDead = renamedStat.ino === expectedIno && (
      (renamedParsed.complete && renamedParsed.pid !== null && !isPidAlive(renamedParsed.pid))
      || (!renamedParsed.complete && !currentParsed.complete)
    )
    if (!confirmedDead) {
      try { linkSync(reclaimTmp, lockPath) } catch {}
      return false
    }
    return true
  } catch (err) {
    if (err?.code === 'ENOENT') return false
    throw err
  } finally {
    try { rmSync(reclaimTmp, { force: true }) } catch {}
    if (guardFd !== null) {
      try { closeSync(guardFd) } catch {}
    }
    try {
      if (guardIno !== null && statSync(guardPath).ino === guardIno) {
        const gNow = parseLockContent(readFileSync(guardPath, 'utf8'))
        if (gNow.token === guardToken) unlinkSync(guardPath)
      }
    } catch {}
  }
}

export function withExclusiveFileLockSync(
  lockPath,
  fn,
  { timeoutMs = 3000, staleMs = 5000, pollMs = 4 } = {},
) {
  if (typeof lockPath !== 'string' || !lockPath.trim()) {
    throw new TypeError('withExclusiveFileLockSync: lockPath must be a non-empty string')
  }
  if (typeof fn !== 'function') {
    throw new TypeError('withExclusiveFileLockSync: fn must be a function')
  }
  const effTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : 3000
  const effStaleMs = Number.isFinite(staleMs) && staleMs > 0 ? staleMs : 5000
  const effPollMs = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 4

  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + effTimeoutMs
  let fd = null
  let ownIno = null
  let ownToken = null
  let lastHolderPid = null

  while (fd === null) {
    let candidateFd = null
    try {
      const candidateToken = randomUUID()
      const payload = `${JSON.stringify({ pid: process.pid, token: candidateToken, createdAt: Date.now() })}\n`
      candidateFd = openSync(lockPath, 'wx', 0o600)
      writeFileSync(candidateFd, payload, 'utf8')
      const candidateIno = fstatSync(candidateFd).ino
      fd = candidateFd
      ownIno = candidateIno
      ownToken = candidateToken
    } catch (err) {
      if (candidateFd !== null) {
        let failedIno = null
        try { failedIno = fstatSync(candidateFd).ino } catch {}
        try { closeSync(candidateFd) } catch {}
        try {
          if (failedIno !== null && statSync(lockPath).ino === failedIno) {
            unlinkSync(lockPath)
          }
        } catch {}
      }
      if (err?.code !== 'EEXIST') throw err

      let lockStat = null
      let parsed = null
      try {
        lockStat = statSync(lockPath)
        parsed = parseLockContent(readFileSync(lockPath, 'utf8'))
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') continue
      }

      if (lockStat !== null && parsed !== null) {
        if (parsed.pid !== null) lastHolderPid = parsed.pid
        const now = Date.now()
        const ageMs = Math.max(
          now - lockStat.mtimeMs,
          parsed.createdAt !== null ? now - parsed.createdAt : 0,
        )
        if (!parsed.complete) {
          if (ageMs > effStaleMs && tryReclaimDeadLock(lockPath, lockStat.ino, effStaleMs)) {
            continue
          }
        } else if (parsed.pid !== null && !isPidAlive(parsed.pid)) {
          if (ageMs > effStaleMs && tryReclaimDeadLock(lockPath, lockStat.ino, effStaleMs)) {
            continue
          }
        }
      }

      if (Date.now() >= deadline) {
        if (
          lockStat !== null
          && parsed !== null
          && parsed.complete
          && parsed.pid !== null
          && !isPidAlive(parsed.pid)
          && tryReclaimDeadLock(lockPath, lockStat.ino, effStaleMs)
        ) {
          continue
        }
        const timeoutErr = new Error(
          `withExclusiveFileLockSync: timed out after ${effTimeoutMs}ms waiting for lock "${lockPath}"${lastHolderPid !== null ? ` (held by pid ${lastHolderPid})` : ''}`,
        )
        timeoutErr.code = 'ELOCKTIMEOUT'
        timeoutErr.retryable = true
        timeoutErr.holderPid = lastHolderPid
        throw timeoutErr
      }
      sleepSyncMs(effPollMs)
    }
  }

  try {
    return fn()
  } finally {
    try { closeSync(fd) } catch {}
    try {
      if (ownIno !== null && statSync(lockPath).ino === ownIno) {
        const current = parseLockContent(readFileSync(lockPath, 'utf8'))
        if (current.token === ownToken) {
          unlinkSync(lockPath)
        }
      }
    } catch {}
  }
}

export function writeAtomicFileSync(
  filePath,
  content,
  {
    defaultMode = 0o600,
    dirMode = 0o700,
    followSymlink = true,
    tmpPrefix,
    tempPrefix,
  } = {},
) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new TypeError('writeAtomicFileSync: filePath must be a non-empty string')
  }
  if (typeof content !== 'string' && !isByteView(content)) {
    throw new TypeError('writeAtomicFileSync: content must be a string, Buffer, or Uint8Array')
  }

  mkdirSync(dirname(filePath), { recursive: true, mode: dirMode })

  let info
  try {
    info = lstatSync(filePath)
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }

  const isSymlink = Boolean(info?.isSymbolicLink())
  const target = (isSymlink && followSymlink) ? realpathSync(filePath) : filePath
  const targetDir = dirname(target)
  if (targetDir !== dirname(filePath)) {
    mkdirSync(targetDir, { recursive: true, mode: dirMode })
  }
  const mode = (info && (!isSymlink || followSymlink))
    ? (statSync(target).mode & 0o777)
    : defaultMode

  const rawPrefix = tmpPrefix ?? tempPrefix
  const prefix = typeof rawPrefix === 'string' && rawPrefix.trim() ? rawPrefix.trim().replace(/-+$/, '') : '.memex-atomic'
  const tmpPath = join(targetDir, `${prefix}-${basename(filePath)}-${process.pid}-${randomUUID()}.tmp`)
  try {
    writeFileSync(tmpPath, content, { flag: 'wx', mode })
    chmodSync(tmpPath, mode)
    renameSync(tmpPath, target)
    return target
  } finally {
    try {
      unlinkSync(tmpPath)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
  }
}

export function prepareCachedStatement(db, sql, maxEntries = 64) {
  if ((typeof db !== 'object' && typeof db !== 'function') || db === null) {
    throw new TypeError('prepareCachedStatement: db must be a non-null object supporting WeakMap keys')
  }
  if (typeof db.prepare !== 'function') {
    throw new TypeError('prepareCachedStatement: db.prepare must be a function')
  }
  if (typeof sql !== 'string' || sql.length === 0) {
    throw new TypeError('prepareCachedStatement: sql must be a non-empty string')
  }
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) {
    throw new RangeError('prepareCachedStatement: maxEntries must be a positive integer')
  }

  let lru = STATEMENT_CACHE.get(db)
  if (lru === undefined) {
    lru = new Map()
    try {
      STATEMENT_CACHE.set(db, lru)
    } catch (err) {
      throw new TypeError(`prepareCachedStatement: db cannot be used as a WeakMap key (${err?.message ?? err})`)
    }
  }

  const cached = lru.get(sql)
  if (cached !== undefined) {
    lru.delete(sql)
    lru.set(sql, cached)
    while (lru.size > maxEntries) lru.delete(lru.keys().next().value)
    return cached
  }

  const stmt = db.prepare(sql)
  if (stmt === undefined || stmt === null) {
    throw new TypeError('prepareCachedStatement: db.prepare(sql) returned an empty statement')
  }
  while (lru.size >= maxEntries) lru.delete(lru.keys().next().value)
  lru.set(sql, stmt)
  return stmt
}
