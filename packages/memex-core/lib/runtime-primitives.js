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

  while (fd === null) {
    let candidateFd = null
    try {
      candidateFd = openSync(lockPath, 'wx', 0o600)
      writeFileSync(candidateFd, `${process.pid}\n`)
      try { ownIno = fstatSync(candidateFd).ino } catch {}
      fd = candidateFd
    } catch (err) {
      if (candidateFd !== null) {
        try { closeSync(candidateFd) } catch {}
        try { rmSync(lockPath, { force: true }) } catch {}
      }
      if (err?.code !== 'EEXIST') throw err
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > effStaleMs) {
          rmSync(lockPath, { force: true })
          continue
        }
      } catch (statErr) {
        if (statErr?.code === 'ENOENT') continue
      }
      if (Date.now() >= deadline) {
        rmSync(lockPath, { force: true })
        continue
      }
      sleepSyncMs(effPollMs)
    }
  }

  try {
    return fn()
  } finally {
    try { closeSync(fd) } catch {}
    try {
      if (ownIno === null || statSync(lockPath).ino === ownIno) {
        rmSync(lockPath, { force: true })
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
