import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { captureCompactionBoundary, upsertRollingContinuityLedger } from '@qiuxu/memex-core/compaction-capture'
import { AgentMemory } from '@qiuxu/memex-core/engine'
import * as primitives from '@qiuxu/memex-core/runtime-primitives'
import {
  isPidAlive,
  prepareCachedStatement,
  sha256FileSync,
  sha256Hex,
  sleepSyncMs,
  withExclusiveFileLockSync,
  writeAtomicFileSync,
} from '@qiuxu/memex-core/runtime-primitives'

function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), `memex-rt-${prefix}-`))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('runtime-primitives exports exact 7 core functions', () => {
  assert.deepEqual(Object.keys(primitives).sort(), [
    'isPidAlive',
    'prepareCachedStatement',
    'sha256FileSync',
    'sha256Hex',
    'sleepSyncMs',
    'withExclusiveFileLockSync',
    'writeAtomicFileSync',
  ])
})

test('sha256Hex and sha256FileSync match across UTF-8 string, Buffer, Uint8Array subarray, and file', () => {
  assert.equal(sha256Hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')

  const sample = 'Memex v0.68 连续性原语\0🔥'
  const buf = Buffer.from(sample, 'utf8')
  const padded = new Uint8Array(buf.length + 6)
  padded.set(buf, 3)

  const expected = sha256Hex(sample)
  assert.match(expected, /^[0-9a-f]{64}$/)
  assert.equal(sha256Hex(buf), expected)
  assert.equal(sha256Hex(new Uint8Array(buf)), expected)
  assert.equal(sha256Hex(padded.subarray(3, 3 + buf.length)), expected)
  assert.throws(() => sha256Hex(null), TypeError)
  assert.throws(() => sha256Hex(12345), TypeError)

  withTempDir('sha', (dir) => {
    const file = join(dir, 'payload.bin')
    writeFileSync(file, buf)
    assert.equal(sha256FileSync(file), expected)
    assert.throws(() => sha256FileSync(''), TypeError)
    assert.throws(() => sha256FileSync(join(dir, 'missing.bin')), /ENOENT/)
  })
})

test('isPidAlive and sleepSyncMs handle live/dead/EPERM PIDs and non-positive/NaN durations', () => {
  assert.equal(isPidAlive(process.pid), true)
  for (const v of [undefined, null, 0, -1, NaN, '123', 3.14]) assert.equal(isPidAlive(v), true)

  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
  if (Number.isSafeInteger(exited.pid) && exited.pid > 0) assert.equal(isPidAlive(exited.pid), false)

  const origKill = process.kill
  try {
    process.kill = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) }
    assert.equal(isPidAlive(424242), true)
    process.kill = () => { throw Object.assign(new Error('dead'), { code: 'ESRCH' }) }
    assert.equal(isPidAlive(424242), false)
  } finally {
    process.kill = origKill
  }

  const t0 = performance.now()
  sleepSyncMs(0)
  sleepSyncMs(-10)
  sleepSyncMs(NaN)
  assert.ok(performance.now() - t0 < 50)

  const t1 = performance.now()
  sleepSyncMs(12)
  assert.ok(performance.now() - t1 >= 8)
})

test('prepareCachedStatement reuses StatementSync on DatabaseSync(:memory:), refreshes LRU, and guards mocks', () => {
  const db1 = new DatabaseSync(':memory:')
  const db2 = new DatabaseSync(':memory:')
  try {
    db1.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER)')
    db2.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER)')

    const s1a = prepareCachedStatement(db1, 'INSERT INTO kv (k, v) VALUES (?, ?)')
    const s1b = prepareCachedStatement(db1, 'INSERT INTO kv (k, v) VALUES (?, ?)')
    const s2 = prepareCachedStatement(db2, 'INSERT INTO kv (k, v) VALUES (?, ?)')
    assert.equal(s1a, s1b)
    assert.notEqual(s1a, s2)
    s1a.run('alpha', 68)
    assert.equal(prepareCachedStatement(db1, 'SELECT v FROM kv WHERE k = ?').get('alpha').v, 68)

    const dbLru = new DatabaseSync(':memory:')
    try {
      const q1 = prepareCachedStatement(dbLru, 'SELECT 1 AS n', 3)
      const q2 = prepareCachedStatement(dbLru, 'SELECT 2 AS n', 3)
      const q3 = prepareCachedStatement(dbLru, 'SELECT 3 AS n', 3)
      assert.equal(prepareCachedStatement(dbLru, 'SELECT 1 AS n', 3), q1)
      assert.equal(prepareCachedStatement(dbLru, 'SELECT 4 AS n', 3).get().n, 4)
      assert.equal(prepareCachedStatement(dbLru, 'SELECT 1 AS n', 3), q1)
      assert.equal(prepareCachedStatement(dbLru, 'SELECT 3 AS n', 3), q3)
      assert.notEqual(prepareCachedStatement(dbLru, 'SELECT 2 AS n', 3), q2)

      assert.throws(() => prepareCachedStatement(dbLru, 'SELECT * FROM missing_tbl', 3))
      assert.equal(prepareCachedStatement(dbLru, 'SELECT 3 AS n', 3), q3)
    } finally {
      dbLru.close()
    }

    assert.throws(() => prepareCachedStatement(null, 'SELECT 1'), TypeError)
    assert.throws(() => prepareCachedStatement('primitive', 'SELECT 1'), TypeError)
    assert.throws(() => prepareCachedStatement({}, 'SELECT 1'), TypeError)
    assert.throws(() => prepareCachedStatement(db1, ''), TypeError)
    assert.throws(() => prepareCachedStatement(db1, 'SELECT 1', 0), RangeError)
  } finally {
    db1.close()
    db2.close()
  }
})

test('writeAtomicFileSync preserves symlinks and target permissions without leaving temp files', () => {
  withTempDir('atomic', (dir) => {
    const targetDir = join(dir, 'real')
    mkdirSync(targetDir, { recursive: true })
    const realFile = join(targetDir, 'config.json')
    writeFileSync(realFile, '{"v":1}\n')
    chmodSync(realFile, 0o644)

    const linkFile = join(dir, 'link-config.json')
    symlinkSync(realFile, linkFile)

    writeAtomicFileSync(linkFile, '{"v":2}\n')
    assert.equal(lstatSync(linkFile).isSymbolicLink(), true)
    assert.equal(readFileSync(realFile, 'utf8'), '{"v":2}\n')
    assert.equal(statSync(realFile).mode & 0o777, 0o644)
    assert.equal(readdirSync(targetDir).filter((n) => n.endsWith('.tmp')).length, 0)
  })
})

test('withExclusiveFileLockSync writes owner JSON, reclaims dead-PID locks, refuses to steal live locks (ELOCKTIMEOUT), and guards release by ino + token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'memex-rt-lock-'))
  try {
    const lockPath = join(dir, 'nested', 'resource.lock')
    mkdirSync(join(dir, 'nested'), { recursive: true })

    // 1. Dead PID lock (obtained from an actually exited child process) is safely reclaimed
    const deadChild = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
    assert.ok(Number.isSafeInteger(deadChild.pid) && deadChild.pid > 0)
    writeFileSync(lockPath, `${JSON.stringify({ pid: deadChild.pid, token: 'dead-token-1', createdAt: Date.now() - 10_000 })}\n`)
    const past = new Date(Date.now() - 10_000)
    utimesSync(lockPath, past, past)

    const out = withExclusiveFileLockSync(lockPath, () => {
      assert.equal(existsSync(lockPath), true)
      const owner = JSON.parse(readFileSync(lockPath, 'utf8').trim())
      assert.equal(owner.pid, process.pid)
      assert.equal(typeof owner.token, 'string')
      assert.ok(owner.token.length >= 16)
      assert.equal(typeof owner.createdAt, 'number')
      return 'acquired'
    }, { staleMs: 100, timeoutMs: 500 })
    assert.equal(out, 'acquired')
    assert.equal(existsSync(lockPath), false)

    // 2. Active live holder exceeding BOTH staleMs and timeoutMs MUST NOT be stolen -> throws ELOCKTIMEOUT
    const liveHolder = spawn(process.execPath, [
      '-e',
      'process.stdout.write("ALIVE\\n"); process.stdin.once("data", () => process.exit(0))',
    ], { stdio: ['pipe', 'pipe', 'pipe'] })
    try {
      await new Promise((resolveReady, rejectReady) => {
        liveHolder.once('error', rejectReady)
        liveHolder.stdout.once('data', () => resolveReady())
      })
      const livePayload = `${JSON.stringify({ pid: liveHolder.pid, token: 'live-holder-token', createdAt: Date.now() - 20_000 })}\n`
      writeFileSync(lockPath, livePayload)
      utimesSync(lockPath, past, past)
      const beforeIno = statSync(lockPath).ino

      assert.throws(
        () => withExclusiveFileLockSync(lockPath, () => 'must-not-run', { timeoutMs: 60, staleMs: 20, pollMs: 4 }),
        (err) => err?.code === 'ELOCKTIMEOUT' && err?.retryable === true && err?.holderPid === liveHolder.pid,
      )
      assert.equal(existsSync(lockPath), true, 'live holder lock file must remain untouched after waiter timeout')
      assert.equal(statSync(lockPath).ino, beforeIno)
      assert.equal(readFileSync(lockPath, 'utf8'), livePayload)
      rmSync(lockPath, { force: true })
    } finally {
      liveHolder.stdin.end('bye')
      await new Promise((r) => liveHolder.once('close', r))
    }

    // 3. Delayed release must verify both ino and token so a replaced lock file is never unlinked
    withExclusiveFileLockSync(lockPath, () => {
      // Simulate external replacement (even if inode were reused on tmpfs, token differs)
      rmSync(lockPath, { force: true })
      writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, token: 'new-owner-token', createdAt: Date.now() })}\n`)
    })
    assert.equal(existsSync(lockPath), true, 'delayed finally release must not delete lock with different token')
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8').trim()).token, 'new-owner-token')
    rmSync(lockPath, { force: true })

    // 4. Clean release on callback exception
    assert.throws(() => {
      withExclusiveFileLockSync(lockPath, () => {
        throw new Error('boom')
      })
    }, /boom/)
    assert.equal(existsSync(lockPath), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('upsertRollingContinuityLedger deduplicates, marks superseded on empty retraction, and does not resurrect superseded items', () => {
  withTempDir('rolling', (dir) => {
    const project = join(dir, 'proj')
    mkdirSync(project, { recursive: true })
    const mem = new AgentMemory({ root: join(dir, 'store'), cwd: project, sessionId: 'sess-r1', levels: ['l2'] })
    try {
      captureCompactionBoundary(mem, {
        compactionId: 'e1',
        rawTranscript: 'User: 必须保持 RULE_ALPHA_01 兼容。\nAssistant: 好的。',
      })
      const ledgerId = `mem_${sha256Hex(`rolling-constraints\0${mem.workspaceKey}\0sess-r1`).slice(0, 10)}`
      let card = mem.store.get(ledgerId, mem.visibilityFilter())
      assert.equal(card.status, 'pinned')
      assert.ok(card.body.includes('RULE_ALPHA_01'))

      // Retract the only constraint -> ledger becomes superseded
      captureCompactionBoundary(mem, {
        compactionId: 'e2',
        rawTranscript: 'User: 取消约束 RULE_ALPHA_01。\nAssistant: 已撤销。',
      })
      card = mem.store.get(ledgerId, mem.visibilityFilter())
      assert.equal(card.status, 'superseded')

      // Add a fresh constraint in epoch 3 -> RULE_ALPHA_01 must NOT resurrect!
      captureCompactionBoundary(mem, {
        compactionId: 'e3',
        rawTranscript: 'User: 必须保持 RULE_BETA_02 零外部依赖。\nAssistant: 收到。',
      })
      card = mem.store.get(ledgerId, mem.visibilityFilter())
      assert.equal(card.status, 'pinned')
      assert.ok(card.body.includes('RULE_BETA_02'))
      assert.ok(!card.body.includes('RULE_ALPHA_01'), 'superseded constraint must not resurrect on subsequent compaction')

      // Direct helper call sanity check
      const noop = upsertRollingContinuityLedger(mem, {
        ledgerId,
        sessionId: 'sess-r1',
        kind: 'decision',
        title: 'Active session constraints (rolling ledger)',
        useWhen: 'check constraints',
        constraintKind: 'requirement',
        ledgerKey: 'constraints',
        newItems: [],
      })
      assert.equal(noop, null)
    } finally {
      mem.close()
    }
  })
})
