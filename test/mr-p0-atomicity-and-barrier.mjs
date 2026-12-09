import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { AgentMemory } from '@qiuxu/memex-core/engine'
import { findActiveTopicRecords, syncProjectDelta } from '@qiuxu/memex-core/project-coordination'
import { isPidAlive, sleepSyncMs, withExclusiveFileLockSync } from '@qiuxu/memex-core/runtime-primitives'
import { LocalStoreCore, recordBodyFromFile } from '@qiuxu/memex-core/store'

const SELF_PATH = fileURLToPath(import.meta.url)
const REGISTER_PATH = fileURLToPath(new URL('./register.mjs', import.meta.url))

function waitForGoBarrier(barrierDir, label, timeoutMs = 10_000) {
  const readyAtMs = Date.now()
  writeFileSync(
    join(barrierDir, `ready-${process.pid}`),
    `${JSON.stringify({ pid: process.pid, label, readyAtMs })}\n`,
  )
  const goPath = join(barrierDir, 'go')
  const deadline = Date.now() + timeoutMs
  while (!existsSync(goPath)) {
    if (Date.now() >= deadline) {
      throw new Error(`worker ${label} (${process.pid}) timed out waiting for barrier go signal`)
    }
    sleepSyncMs(1)
  }
  return { readyAtMs, barrierReleasedAtMs: Date.now() }
}

function runWorkerEntry() {
  const payload = JSON.parse(process.env.MEMEX_WORKER_PAYLOAD ?? '{}')
  const { action } = payload

  if (action === 'barrier-publish' || action === 'barrier-resolve' || action === 'barrier-claim') {
    const mem = new AgentMemory({
      root: payload.root,
      cwd: payload.cwd,
      sessionId: payload.sessionId,
      levels: ['l2', 'l3'],
    })
    let timing = { readyAtMs: null, barrierReleasedAtMs: null }
    let txAcquiredAtMs = null
    let beforeCommitAtMs = null
    try {
      // Warm database connection BEFORE arriving at the pre-lock barrier
      void mem.openReceipt
      timing = waitForGoBarrier(payload.barrierDir, payload.label ?? payload.sessionId)
      if (Number(payload.postGoDelayMs) > 0) {
        sleepSyncMs(Number(payload.postGoDelayMs))
      }
      const txAttemptAtMs = Date.now()
      const faultHook = (step) => {
        if (step === 'after_check' && txAcquiredAtMs === null) txAcquiredAtMs = Date.now()
        if (step === 'before_commit') {
          beforeCommitAtMs = Date.now()
          if (Number(payload.holdInsideLockMs) > 0) sleepSyncMs(Number(payload.holdInsideLockMs))
        }
      }
      let result
      if (action === 'barrier-publish') {
        result = mem.writeProjectShared({ ...payload.args, _faultHook: faultHook })
      } else if (action === 'barrier-resolve') {
        result = mem.resolveProjectConflict({ ...payload.args, _faultHook: faultHook })
      } else {
        result = mem.claimProjectHandoff({ ...payload.args, _faultHook: faultHook })
      }
      const completedAtMs = Date.now()
      process.stdout.write(`${JSON.stringify({
        ok: true,
        pid: process.pid,
        label: payload.label ?? payload.sessionId,
        sessionId: payload.sessionId,
        ...timing,
        txAttemptAtMs,
        txAcquiredAtMs,
        beforeCommitAtMs,
        completedAtMs,
        revision: result.record?.revision ?? null,
        recordId: result.record?.id ?? null,
        result,
      })}\n`)
    } catch (err) {
      const completedAtMs = Date.now()
      process.stdout.write(`${JSON.stringify({
        ok: false,
        pid: process.pid,
        label: payload.label ?? payload.sessionId,
        sessionId: payload.sessionId,
        ...timing,
        txAcquiredAtMs,
        beforeCommitAtMs,
        completedAtMs,
        errorCode: err?.code ?? null,
        errorMessage: err?.message ?? String(err),
        competingIds: err?.competingIds ?? null,
        currentTopicRevision: err?.currentTopicRevision ?? null,
        missingRecordIds: err?.missingRecordIds ?? null,
        claimedBySession: err?.claimedBySession ?? null,
      })}\n`)
    } finally {
      mem.close()
    }
    return
  }

  if (action === 'sigkill-at-step') {
    const mem = new AgentMemory({
      root: payload.root,
      cwd: payload.cwd,
      sessionId: payload.sessionId,
      levels: ['l2', 'l3'],
    })
    try {
      void mem.openReceipt
      const faultHook = (step) => {
        if (step === payload.killAtStep) {
          process.kill(process.pid, 'SIGKILL')
        }
      }
      if (payload.operation === 'resolve') {
        mem.resolveProjectConflict({ ...payload.args, _faultHook: faultHook })
      } else {
        mem.writeProjectShared({ ...payload.args, _faultHook: faultHook })
      }
    } finally {
      mem.close()
    }
    return
  }

  if (action === 'lock-hold') {
    const { lockPath, acquiredFile, holdMs = 300, sigkillWhileHolding = false, lockOptions = {} } = payload
    try {
      const res = withExclusiveFileLockSync(lockPath, () => {
        const raw = readFileSync(lockPath, 'utf8')
        const ino = statSync(lockPath).ino
        if (acquiredFile) {
          writeFileSync(acquiredFile, `${JSON.stringify({
            pid: process.pid,
            acquiredAtMs: Date.now(),
            ino,
            owner: JSON.parse(raw.trim()),
          })}\n`)
        }
        if (sigkillWhileHolding) {
          process.kill(process.pid, 'SIGKILL')
        }
        sleepSyncMs(holdMs)
        const stillExistsBeforeRelease = existsSync(lockPath)
        const inoBeforeRelease = stillExistsBeforeRelease ? statSync(lockPath).ino : null
        return { stillExistsBeforeRelease, inoBeforeRelease, initialIno: ino }
      }, lockOptions)
      process.stdout.write(`${JSON.stringify({ ok: true, pid: process.pid, ...res })}\n`)
    } catch (err) {
      process.stdout.write(`${JSON.stringify({
        ok: false,
        pid: process.pid,
        errorCode: err?.code ?? null,
        retryable: err?.retryable ?? null,
        holderPid: err?.holderPid ?? null,
        errorMessage: err?.message ?? String(err),
      })}\n`)
    }
    return
  }

  if (action === 'barrier-lock-waiter') {
    const { barrierDir, label, lockPath, holdMs = 20, lockOptions = {} } = payload
    const timing = waitForGoBarrier(barrierDir, label)
    try {
      const out = withExclusiveFileLockSync(lockPath, () => {
        const enterMs = Date.now()
        const owner = JSON.parse(readFileSync(lockPath, 'utf8').trim())
        sleepSyncMs(holdMs)
        const exitMs = Date.now()
        return { enterMs, exitMs, owner }
      }, lockOptions)
      process.stdout.write(`${JSON.stringify({
        ok: true,
        pid: process.pid,
        label,
        ...timing,
        ...out,
      })}\n`)
    } catch (err) {
      process.stdout.write(`${JSON.stringify({
        ok: false,
        pid: process.pid,
        label,
        ...timing,
        completedAtMs: Date.now(),
        errorCode: err?.code ?? null,
        retryable: err?.retryable ?? null,
        holderPid: err?.holderPid ?? null,
        errorMessage: err?.message ?? String(err),
      })}\n`)
    }
    return
  }

  throw new Error(`Unknown worker action: ${String(action)}`)
}

if (process.env.MEMEX_MR_P0_WORKER === '1') {
  runWorkerEntry()
  process.exit(0)
}

const { test } = await import('node:test')

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `memex-mr-p0-${prefix}-`))
}

function parseFrontmatterFields(fileText) {
  assert.ok(fileText.startsWith('---\n'), 'record markdown must start with YAML frontmatter')
  const end = fileText.indexOf('\n---\n', 4)
  assert.ok(end > 0, 'record markdown must terminate YAML frontmatter')
  const lines = fileText.slice(4, end).split('\n')
  const map = {}
  for (const line of lines) {
    const colon = line.indexOf(': ')
    if (colon > 0) {
      const k = line.slice(0, colon).trim()
      const v = line.slice(colon + 2)
      map[k] = JSON.parse(v)
    }
  }
  return map
}

function listMarkdownFilesRecursive(dir) {
  if (!existsSync(dir)) return []
  const found = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...listMarkdownFilesRecursive(full))
    } else if (entry.name.endsWith('.md')) {
      found.push(full)
    }
  }
  return found
}

/**
 * Verify 100% invariant consistency between SQLite `records`, `records_fts`,
 * `.file-transactions` journals, and on-disk Markdown frontmatter + bodies.
 */
function assertStoreAndDiskConsistent(root, workspaceKey) {
  const store = new LocalStoreCore({ root, capacityTokens: 1_000_000 })
  try {
    const db = store.database()
    const txDir = join(root, '.file-transactions')
    if (existsSync(txDir)) {
      const pendingManifests = readdirSync(txDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(join(txDir, e.name, 'manifest.json')))
      assert.equal(pendingManifests.length, 0, 'no pending .file-transactions manifests may remain after open/commit')
    }

    const rows = db.prepare('SELECT rowid, * FROM records WHERE workspace_key = ? ORDER BY revision ASC, id ASC').all(workspaceKey)
    const indexedPaths = new Set()
    for (const row of rows) {
      assert.equal(existsSync(row.path), true, `indexed file missing on disk for ${row.id}: ${row.path}`)
      indexedPaths.add(row.path)
      const rawText = readFileSync(row.path, 'utf8')
      const fm = parseFrontmatterFields(rawText)
      assert.equal(fm.id, row.id)
      assert.equal(fm.status, row.status, `frontmatter status drift for ${row.id}`)
      assert.equal(fm.trust, row.trust, `frontmatter trust drift for ${row.id}`)
      assert.equal(fm.title, row.title, `frontmatter title drift for ${row.id}`)
      assert.deepEqual(fm.provenance, JSON.parse(row.provenance_json), `frontmatter provenance drift for ${row.id}`)
      assert.deepEqual(fm.links, JSON.parse(row.links_json), `frontmatter links drift for ${row.id}`)

      const loaded = store.get(row.id, { workspaceKey })
      assert.ok(loaded, `store.get(${row.id}) returned undefined`)
      assert.equal(loaded.body, recordBodyFromFile(rawText), `body mismatch for ${row.id}`)

      const ftsRow = db.prepare('SELECT title, summary FROM records_fts WHERE rowid = ?').get(row.rowid)
      assert.ok(ftsRow, `missing records_fts entry for ${row.id} (rowid=${row.rowid})`)
      assert.equal(ftsRow.title, row.title)
    }

    const diskFiles = listMarkdownFilesRecursive(join(root, 'records', workspaceKey))
    for (const filePath of diskFiles) {
      assert.equal(indexedPaths.has(filePath), true, `orphan unindexed record file found on disk: ${filePath}`)
    }
    return rows.map((r) => store.cardFromRow(r))
  } finally {
    store.close()
  }
}

/**
 * Spawn N real Node worker subprocesses, synchronize all of them at a pre-lock
 * filesystem barrier (`ready-<pid>` -> single `go` release), and collect their
 * JSON execution receipts.
 */
async function runBarrierWorkers(barrierDir, workerPayloads) {
  mkdirSync(barrierDir, { recursive: true })
  const children = workerPayloads.map((payload) => {
    const child = spawn(process.execPath, ['--import', REGISTER_PATH, SELF_PATH], {
      env: {
        ...process.env,
        MEMEX_MR_P0_WORKER: '1',
        MEMEX_WORKER_PAYLOAD: JSON.stringify({ ...payload, barrierDir }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const done = new Promise((resolveDone, rejectDone) => {
      child.once('error', rejectDone)
      child.once('close', (code, signal) => resolveDone({ pid: child.pid, code, signal, stdout, stderr }))
    })
    return { child, done }
  })

  // Wait for every worker subprocess to write its ready-<pid> marker
  const expectedPids = children.map((c) => c.child.pid)
  const waitDeadline = Date.now() + 10_000
  while (true) {
    const allReady = expectedPids.every((pid) => existsSync(join(barrierDir, `ready-${pid}`)))
    if (allReady) break
    if (Date.now() >= waitDeadline) {
      for (const { child } of children) {
        try { child.kill('SIGKILL') } catch {}
      }
      throw new Error(`Timed out waiting for ${expectedPids.length} workers to arrive at pre-lock barrier`)
    }
    await new Promise((r) => setTimeout(r, 4))
  }

  const goWrittenAtMs = Date.now()
  writeFileSync(join(barrierDir, 'go'), `${goWrittenAtMs}\n`)

  const rawOutcomes = await Promise.all(children.map((c) => c.done))
  const receipts = rawOutcomes.map((o) => {
    assert.equal(o.code, 0, `worker pid=${o.pid} failed (signal=${o.signal}): ${o.stderr || o.stdout}`)
    const parsed = JSON.parse(o.stdout.trim())
    assert.ok(parsed.readyAtMs <= goWrittenAtMs + 5, 'worker must arrive at barrier before go release')
    assert.ok(parsed.barrierReleasedAtMs >= goWrittenAtMs - 2, 'worker must release after go signal')
    return parsed
  })

  return { goWrittenAtMs, receipts }
}

// ── 1. MR-01 Full Pagination, Composite Cursor & Convergence Acceptance ──────

test('MR-01: 3+ page pagination (15 records, limit=5), legacy revision=0 composite cursor, filter mismatch guard, whole-page author filter progress, mid-scan inserts/updates convergence, and empty continuation', () => {
  const dir = makeTempDir('mr01-delta')
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(project, { recursive: true })

  const memA = new AgentMemory({ root, cwd: project, sessionId: 'sess-alpha', levels: ['l2', 'l3'] })
  const memB = new AgentMemory({ root, cwd: project, sessionId: 'sess-beta', levels: ['l2', 'l3'] })

  try {
    // 1A. 15 records paginated with limit=5 across 3 data pages + 1 empty tail poll
    const expected15Ids = []
    for (let i = 1; i <= 15; i += 1) {
      const writer = i % 2 === 1 ? memA : memB
      const pub = writer.writeProjectShared({
        projectRole: 'interface_contract',
        topicKey: `contract:svc-${String(i).padStart(2, '0')}`,
        contractVersion: 'v1',
        title: `Service contract ${i}`,
        body: `Specification payload for service ${i}.`,
      })
      expected15Ids.push(pub.record.id)
    }

    const pages15 = []
    const delivered15Ids = []
    let cursor = null
    while (true) {
      const delta = syncProjectDelta(memA.store, {
        workspaceKey: memA.workspaceKey,
        ...(cursor ? { cursor } : { sinceRevision: 0 }),
        limit: 5,
      })
      assert.equal(delta.semantics, 'current_state_convergence')
      assert.equal(delta.truncated, delta.hasMore)
      assert.equal(delta.highWatermarkRevision, 15)
      pages15.push(delta)
      delivered15Ids.push(...delta.changes.map((c) => c.id))
      cursor = delta.nextCursor
      if (!delta.hasMore) break
    }

    assert.equal(pages15.length, 3, '15 records at limit=5 must take exact 3 pages without extra round-trip')
    assert.deepEqual(pages15.map((p) => p.changesCount), [5, 5, 5])
    assert.deepEqual(pages15.map((p) => p.hasMore), [true, true, false])
    assert.deepEqual(pages15.map((p) => p.cursorRevision), [5, 10, 15], 'cursorRevision must track last scanned row per page, never jumping to 15 early')
    assert.deepEqual(delivered15Ids, expected15Ids, 'delivered ID sequence across 3 pages must match expected 15/15 records 100%')

    // Also verify JSON-stringified and base64url-encoded cursor strings work identically
    const encodedCursor = Buffer.from(JSON.stringify(pages15[0].nextCursor), 'utf8').toString('base64url')
    const fromBase64 = syncProjectDelta(memA.store, {
      workspaceKey: memA.workspaceKey,
      cursor: encodedCursor,
      limit: 5,
    })
    assert.deepEqual(fromBase64.changes.map((c) => c.id), expected15Ids.slice(5, 10))

    // 1B. Empty continuation when no changes occurred
    const emptyTail1 = syncProjectDelta(memA.store, { workspaceKey: memA.workspaceKey, cursor, limit: 5 })
    const emptyTail2 = syncProjectDelta(memA.store, { workspaceKey: memA.workspaceKey, cursor: emptyTail1.nextCursor, limit: 5 })
    assert.equal(emptyTail1.changesCount, 0)
    assert.equal(emptyTail1.hasChanges, false)
    assert.equal(emptyTail1.hasMore, false)
    assert.equal(emptyTail1.cursorRevision, 15)
    assert.deepEqual(emptyTail2.nextCursor, emptyTail1.nextCursor)
    assert.equal(emptyTail2.changesCount, 0)

    // 1C. Filter signature mismatch throws MEMEX_CURSOR_FILTER_MISMATCH
    assert.throws(
      () => syncProjectDelta(memA.store, {
        workspaceKey: memA.workspaceKey,
        cursor: pages15[0].nextCursor,
        excludeAuthorSession: 'sess-alpha',
        limit: 5,
      }),
      (err) => err?.code === 'MEMEX_CURSOR_FILTER_MISMATCH',
    )
    assert.throws(
      () => syncProjectDelta(memA.store, {
        workspaceKey: 'different-workspace-key',
        cursor: pages15[0].nextCursor,
        limit: 5,
      }),
      (err) => err?.code === 'MEMEX_CURSOR_FILTER_MISMATCH',
    )

    // 1D. Whole page filtered out by excludeAuthorSession still advances cursor without stalling or skipping later records!
    const dirFilter = makeTempDir('mr01-whole-page-filtered')
    const projFilter = join(dirFilter, 'proj')
    mkdirSync(projFilter, { recursive: true })
    const writerSelf = new AgentMemory({ root: join(dirFilter, 'mem'), cwd: projFilter, sessionId: 'sess-self', levels: ['l3'] })
    const writerPeer = new AgentMemory({ root: join(dirFilter, 'mem'), cwd: projFilter, sessionId: 'sess-peer', levels: ['l3'] })
    try {
      // Write 6 records by sess-self (rev 1..6), then 3 by sess-peer (rev 7..9), then 5 by sess-self (rev 10..14), then 2 by sess-peer (rev 15..16)
      const expectedPeerIds = []
      for (let i = 1; i <= 6; i += 1) {
        writerSelf.writeProjectShared({ projectRole: 'failed_attempt', topicKey: `self-a-${i}`, title: `Self A ${i}`, body: `Self body ${i}` })
      }
      for (let i = 1; i <= 3; i += 1) {
        expectedPeerIds.push(writerPeer.writeProjectShared({ projectRole: 'failed_attempt', topicKey: `peer-a-${i}`, title: `Peer A ${i}`, body: `Peer body ${i}` }).record.id)
      }
      for (let i = 1; i <= 5; i += 1) {
        writerSelf.writeProjectShared({ projectRole: 'failed_attempt', topicKey: `self-b-${i}`, title: `Self B ${i}`, body: `Self B body ${i}` })
      }
      for (let i = 1; i <= 2; i += 1) {
        expectedPeerIds.push(writerPeer.writeProjectShared({ projectRole: 'failed_attempt', topicKey: `peer-b-${i}`, title: `Peer B ${i}`, body: `Peer B body ${i}` }).record.id)
      }

      const filteredPages = []
      const actualPeerIds = []
      let fCursor = null
      while (true) {
        const page = writerSelf.syncProjectDelta({
          ...(fCursor ? { cursor: fCursor } : { sinceRevision: 0 }),
          excludeAuthorSession: 'sess-self',
          limit: 5,
        })
        filteredPages.push(page)
        actualPeerIds.push(...page.changes.map((c) => c.id))
        fCursor = page.nextCursor
        if (!page.hasMore) break
      }

      // Page 1 scanned rev 1..5 (all authored by sess-self): 0 changes returned, hasMore=true, cursorRevision=5!
      assert.equal(filteredPages[0].changesCount, 0)
      assert.equal(filteredPages[0].hasMore, true)
      assert.equal(filteredPages[0].cursorRevision, 5)
      assert.equal(filteredPages[0].highWatermarkRevision, 16)
      assert.deepEqual(actualPeerIds, expectedPeerIds, 'must deliver 100% of peer records after traversing whole filtered page(s)')
    } finally {
      writerSelf.close()
      writerPeer.close()
      rmSync(dirFilter, { recursive: true, force: true })
    }

    // 1E. Legacy revision=0 composite cursor pagination (6 records sharing revision=0 + 3 modern records, limit=2)
    const dirLegacy = makeTempDir('mr01-legacy-rev0')
    const projLegacy = join(dirLegacy, 'proj')
    const rootLegacy = join(dirLegacy, 'mem')
    mkdirSync(projLegacy, { recursive: true })
    const memLeg = new AgentMemory({ root: rootLegacy, cwd: projLegacy, sessionId: 'sess-leg', levels: ['l3'] })
    try {
      const zeroRevIds = []
      for (let i = 1; i <= 6; i += 1) {
        zeroRevIds.push(memLeg.writeProjectShared({
          projectRole: 'failed_attempt',
          topicKey: `leg-${i}`,
          title: `Legacy zero-rev ${i}`,
          body: `Legacy content ${i}`,
        }).record.id)
      }
      memLeg.store.database().exec('UPDATE records SET revision = 0')
      const postZeroIds = []
      for (let i = 1; i <= 3; i += 1) {
        postZeroIds.push(memLeg.writeProjectShared({
          projectRole: 'failed_attempt',
          topicKey: `post-${i}`,
          title: `Modern rev ${i}`,
          body: `Modern content ${i}`,
        }).record.id)
      }

      // Default sinceRevision=0 (without includeLegacyZeroRevision) remains backward-compatible (only postZeroIds)
      const compatOnly = memLeg.syncProjectDelta({ sinceRevision: 0, limit: 20 })
      assert.deepEqual(compatOnly.changes.map((c) => c.id), postZeroIds)

      // Initial sync with cursor: null, includeLegacyZeroRevision: true paginates all 6 revision=0 + 3 modern rows at limit=2 (5 pages)
      const deliveredLegacyRun = []
      let legCursor = null
      let pageCount = 0
      while (true) {
        const d = memLeg.syncProjectDelta({
          cursor: legCursor,
          ...(pageCount === 0 ? { includeLegacyZeroRevision: true } : {}),
          limit: 2,
        })
        pageCount += 1
        deliveredLegacyRun.push(...d.changes.map((c) => c.id))
        legCursor = d.nextCursor
        if (!d.hasMore) break
      }
      assert.equal(pageCount, 5)
      const expectedZeroSorted = [...zeroRevIds].sort()
      assert.deepEqual(deliveredLegacyRun, [...expectedZeroSorted, ...postZeroIds])
    } finally {
      memLeg.close()
      rmSync(dirLegacy, { recursive: true, force: true })
    }

    // 1F. Concurrent inserts & updates between pages converge 100% to final workspace state
    const dirConv = makeTempDir('mr01-convergence')
    const projConv = join(dirConv, 'proj')
    mkdirSync(projConv, { recursive: true })
    const memConv = new AgentMemory({ root: join(dirConv, 'mem'), cwd: projConv, sessionId: 'sess-conv', levels: ['l3'] })
    try {
      const initialRecords = []
      for (let i = 1; i <= 9; i += 1) {
        initialRecords.push(memConv.writeProjectShared({
          projectRole: 'handoff_blocker',
          topicKey: `handoff:task-${i}`,
          title: `Handoff task ${i}`,
          body: `Initial task ${i} description`,
        }).record)
      }

      const replicaView = new Map()
      const p1 = memConv.syncProjectDelta({ sinceRevision: 0, limit: 4 })
      assert.equal(p1.hasMore, true)
      for (const c of p1.changes) replicaView.set(c.id, c)

      // Mid-pagination mutations:
      // 1) Claim/update record[1] (already delivered on page 1 -> moves to tail revision!)
      const claimedAlreadySeen = memConv.claimProjectHandoff({
        handoffRecordId: initialRecords[1].id,
        claimNote: 'Picked up mid-pagination after page 1',
      }).record
      // 2) Claim/update record[6] (not yet scanned -> moves to tail revision!)
      const claimedUnseen = memConv.claimProjectHandoff({
        handoffRecordId: initialRecords[6].id,
        claimNote: 'Picked up mid-pagination before scan reached it',
      }).record
      // 3) Insert 2 brand-new records
      const added1 = memConv.writeProjectShared({
        projectRole: 'project_goal',
        topicKey: 'goal:mid-page-1',
        title: 'Mid-page goal 1',
        body: 'Added during delta pagination 1',
      }).record
      const added2 = memConv.writeProjectShared({
        projectRole: 'project_goal',
        topicKey: 'goal:mid-page-2',
        title: 'Mid-page goal 2',
        body: 'Added during delta pagination 2',
      }).record

      let convCursor = p1.nextCursor
      while (true) {
        const nextPage = memConv.syncProjectDelta({ cursor: convCursor, limit: 4 })
        for (const c of nextPage.changes) replicaView.set(c.id, c)
        convCursor = nextPage.nextCursor
        if (!nextPage.hasMore) break
      }

      const expectedIdsSet = new Set([
        ...initialRecords.map((r) => r.id),
        added1.id,
        added2.id,
      ])
      assert.deepEqual([...replicaView.keys()].sort(), [...expectedIdsSet].sort(), '11/11 records must be delivered across mid-scan mutations')
      assert.equal(replicaView.get(claimedAlreadySeen.id).revision, claimedAlreadySeen.revision, 'updated page-1 record must re-deliver latest revision')
      assert.equal(replicaView.get(claimedAlreadySeen.id).provenance.coordination.claimedBySession, 'sess-conv')
      assert.equal(replicaView.get(claimedUnseen.id).revision, claimedUnseen.revision, 'updated unseen record must deliver latest revision')
      assert.equal(replicaView.get(claimedUnseen.id).provenance.coordination.claimedBySession, 'sess-conv')
    } finally {
      memConv.close()
      rmSync(dirConv, { recursive: true, force: true })
    }
  } finally {
    memA.close()
    memB.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 2. MR-02 + MR-04 True Pre-Lock Subprocess Barrier Races & Crash Recovery ─

test('MR-02 + MR-04: pre-lock subprocess barrier races on same-topic publish (reject & flag), different-topic parallel publish, and resolve vs 3rd-branch publish interleavings', async () => {
  const dir = makeTempDir('mr02-mr04-barrier')
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(project, { recursive: true })

  try {
    // Seed baseline v1 on topic "contract:auth-token" and "contract:auth-flag"
    const seed = new AgentMemory({ root, cwd: project, sessionId: 'sess-seed', levels: ['l2', 'l3'] })
    let v1Reject
    let v1Flag
    try {
      v1Reject = seed.writeProjectShared({
        projectRole: 'interface_contract',
        topicKey: 'contract:auth-reject',
        contractVersion: 'v1',
        title: 'Auth contract v1 (reject test)',
        body: 'Token payload v1 = { sub, exp }.',
      }).record
      v1Flag = seed.writeProjectShared({
        projectRole: 'interface_contract',
        topicKey: 'contract:auth-flag',
        contractVersion: 'v1',
        title: 'Auth contract v1 (flag test)',
        body: 'Token payload v1 = { sub, exp }.',
      }).record
    } finally {
      seed.close()
    }

    // 2A. Same-topic, same-baseline dual-process barrier publish with onConflict="reject"
    const rejectRace = await runBarrierWorkers(join(dir, 'barrier-pub-reject'), [
      {
        action: 'barrier-publish',
        root,
        cwd: project,
        sessionId: 'sess-pub-r1',
        label: 'pub-r1',
        args: {
          projectRole: 'interface_contract',
          topicKey: 'contract:auth-reject',
          contractVersion: 'v2-r1',
          supersedes: [v1Reject.id],
          expectedTopicRevision: v1Reject.revision,
          onConflict: 'reject',
          title: 'Auth contract v2-r1',
          body: 'Token payload v2-r1 = { sub, exp, aud }.',
        },
      },
      {
        action: 'barrier-publish',
        root,
        cwd: project,
        sessionId: 'sess-pub-r2',
        label: 'pub-r2',
        args: {
          projectRole: 'interface_contract',
          topicKey: 'contract:auth-reject',
          contractVersion: 'v2-r2',
          supersedes: [v1Reject.id],
          expectedTopicRevision: v1Reject.revision,
          onConflict: 'reject',
          title: 'Auth contract v2-r2',
          body: 'Token payload v2-r2 = { sub, exp, scope }.',
        },
      },
    ])

    const rejectWinners = rejectRace.receipts.filter((r) => r.ok)
    const rejectLosers = rejectRace.receipts.filter((r) => !r.ok)
    assert.equal(rejectWinners.length, 1, 'onConflict="reject" must admit strictly 1 winner')
    assert.equal(rejectLosers.length, 1, 'onConflict="reject" must reject strictly 1 contender')
    assert.equal(rejectLosers[0].errorCode, 'MEMEX_TOPIC_CONFLICT')
    assert.deepEqual(rejectLosers[0].competingIds, [rejectWinners[0].recordId])
    assert.equal(rejectLosers[0].currentTopicRevision, rejectWinners[0].revision)
    assertStoreAndDiskConsistent(root, v1Reject.workspaceKey)

    // 2B. Same-topic, same-baseline dual-process barrier publish with onConflict="flag"
    const flagRace = await runBarrierWorkers(join(dir, 'barrier-pub-flag'), [
      {
        action: 'barrier-publish',
        root,
        cwd: project,
        sessionId: 'sess-pub-f1',
        label: 'pub-f1',
        args: {
          projectRole: 'interface_contract',
          topicKey: 'contract:auth-flag',
          contractVersion: 'v2-f1',
          supersedes: [v1Flag.id],
          expectedTopicRevision: v1Flag.revision,
          onConflict: 'flag',
          title: 'Auth contract v2-f1',
          body: 'Token payload v2-f1 = { sub, exp, tenantId }.',
        },
      },
      {
        action: 'barrier-publish',
        root,
        cwd: project,
        sessionId: 'sess-pub-f2',
        label: 'pub-f2',
        args: {
          projectRole: 'interface_contract',
          topicKey: 'contract:auth-flag',
          contractVersion: 'v2-f2',
          supersedes: [v1Flag.id],
          expectedTopicRevision: v1Flag.revision,
          onConflict: 'flag',
          title: 'Auth contract v2-f2',
          body: 'Token payload v2-f2 = { sub, exp, orgId }.',
        },
      },
    ])

    assert.equal(flagRace.receipts.filter((r) => r.ok).length, 2, 'onConflict="flag" must commit both diverging branches')
    const orderedFlag = [...flagRace.receipts].sort((a, b) => a.txAcquiredAtMs - b.txAcquiredAtMs)
    assert.ok(
      orderedFlag[0].beforeCommitAtMs <= orderedFlag[1].txAcquiredAtMs,
      'critical section write transactions must serialize strictly without overlapping inside BEGIN IMMEDIATE',
    )
    assert.equal(orderedFlag[0].result.conflictDetected, false)
    assert.equal(orderedFlag[1].result.conflictDetected, true)
    assert.deepEqual(orderedFlag[1].result.conflictPeerIds, [orderedFlag[0].recordId])

    const inspectStore = new LocalStoreCore({ root, capacityTokens: 1_000_000 })
    try {
      assert.equal(inspectStore.get(v1Flag.id).status, 'superseded')
      const activeFlagged = findActiveTopicRecords(inspectStore, {
        workspaceKey: v1Flag.workspaceKey,
        topicKey: 'contract:auth-flag',
      })
      assert.equal(activeFlagged.length, 2)
      for (const branch of activeFlagged) {
        assert.equal(branch.provenance.conflictFlagged, true)
        assert.equal(branch.provenance.conflictUnresolved, true)
      }
    } finally {
      inspectStore.close()
    }
    assertStoreAndDiskConsistent(root, v1Flag.workspaceKey)

    // 2C. Different-topic parallel publish via barrier -> both succeed with zero conflict
    const diffTopicRace = await runBarrierWorkers(join(dir, 'barrier-diff-topics'), [
      {
        action: 'barrier-publish',
        root,
        cwd: project,
        sessionId: 'sess-topic-x',
        label: 'topic-x',
        args: {
          projectRole: 'interface_contract',
          topicKey: 'contract:independent-x',
          title: 'Independent X',
          body: 'Module X specification.',
        },
      },
      {
        action: 'barrier-publish',
        root,
        cwd: project,
        sessionId: 'sess-topic-y',
        label: 'topic-y',
        args: {
          projectRole: 'interface_contract',
          topicKey: 'contract:independent-y',
          title: 'Independent Y',
          body: 'Module Y specification.',
        },
      },
    ])
    assert.equal(diffTopicRace.receipts.every((r) => r.ok && !r.result.conflictDetected), true)
    assert.notEqual(diffTopicRace.receipts[0].revision, diffTopicRace.receipts[1].revision)

    // 2D-1. Interleaving 1: 3rd-branch publish commits first at barrier, resolve([v2a, v2b]) enters second ->
    // resolve MUST reject cleanly with MEMEX_INCOMPLETE_CONFLICT_RESOLUTION (zero partial supersede!)
    const branchIds = orderedFlag.map((r) => r.recordId)
    const baselineFlagMaxRev = Math.max(...orderedFlag.map((r) => r.revision))
    const interleave3rdFirst = await runBarrierWorkers(join(dir, 'barrier-resolve-vs-3rd-a'), [
      {
        action: 'barrier-publish',
        root,
        cwd: project,
        sessionId: 'sess-pub-f3',
        label: 'pub-3rd-first',
        holdInsideLockMs: 25,
        args: {
          projectRole: 'interface_contract',
          topicKey: 'contract:auth-flag',
          contractVersion: 'v2-f3',
          supersedes: [v1Flag.id],
          expectedTopicRevision: v1Flag.revision,
          onConflict: 'flag',
          title: 'Auth contract v2-f3 (3rd concurrent branch)',
          body: 'Token payload v2-f3 = { sub, exp, region }.',
        },
      },
      {
        action: 'barrier-resolve',
        root,
        cwd: project,
        sessionId: 'sess-resolver-1',
        label: 'resolve-2-of-3',
        postGoDelayMs: 6,
        args: {
          topicKey: 'contract:auth-flag',
          resolvesRecordIds: branchIds,
          contractVersion: 'v3-incomplete',
          title: 'Attempted 2-branch reconciliation',
          body: 'Unified v2-f1 + v2-f2 only.',
        },
      },
    ])

    const pub3rdOutcome = interleave3rdFirst.receipts.find((r) => r.label === 'pub-3rd-first')
    const resIncompleteOutcome = interleave3rdFirst.receipts.find((r) => r.label === 'resolve-2-of-3')
    assert.equal(pub3rdOutcome.ok, true)
    assert.equal(resIncompleteOutcome.ok, false, 'resolve missing 3rd concurrent branch must reject atomically')
    assert.equal(resIncompleteOutcome.errorCode, 'MEMEX_INCOMPLETE_CONFLICT_RESOLUTION')
    assert.deepEqual(resIncompleteOutcome.missingRecordIds, [pub3rdOutcome.recordId])

    // Verify NONE of v2-f1, v2-f2, v2-f3 were superseded!
    const check3Store = new LocalStoreCore({ root, capacityTokens: 1_000_000 })
    try {
      const active3 = findActiveTopicRecords(check3Store, {
        workspaceKey: v1Flag.workspaceKey,
        topicKey: 'contract:auth-flag',
      })
      assert.deepEqual(
        active3.map((r) => r.id).sort(),
        [...branchIds, pub3rdOutcome.recordId].sort(),
        'all 3 competing branches must remain active after rejected incomplete resolve',
      )
    } finally {
      check3Store.close()
    }
    assertStoreAndDiskConsistent(root, v1Flag.workspaceKey)

    // 2D-2. Interleaving 2: Full 3-branch resolve([v2a, v2b, v2c]) commits first at barrier, 4th branch with stale revision enters second ->
    // 4th branch detects reconciled v3 (never silently overwrites v3!)
    const all3Ids = [...branchIds, pub3rdOutcome.recordId]
    const interleaveResolveFirst = await runBarrierWorkers(join(dir, 'barrier-resolve-vs-4th-b'), [
      {
        action: 'barrier-resolve',
        root,
        cwd: project,
        sessionId: 'sess-resolver-full',
        label: 'resolve-all-3',
        holdInsideLockMs: 25,
        args: {
          topicKey: 'contract:auth-flag',
          resolvesRecordIds: all3Ids,
          contractVersion: 'v3-unified',
          title: 'Auth contract v3 unified',
          body: 'Token payload v3 = { sub, exp, tenantId, orgId, region }.',
        },
      },
      {
        action: 'barrier-publish',
        root,
        cwd: project,
        sessionId: 'sess-pub-f4',
        label: 'pub-stale-4th',
        postGoDelayMs: 6,
        args: {
          projectRole: 'interface_contract',
          topicKey: 'contract:auth-flag',
          contractVersion: 'v2-f4',
          expectedTopicRevision: baselineFlagMaxRev,
          onConflict: 'reject',
          title: 'Stale 4th branch',
          body: 'Outdated payload.',
        },
      },
    ])

    const resFullOutcome = interleaveResolveFirst.receipts.find((r) => r.label === 'resolve-all-3')
    const pub4thOutcome = interleaveResolveFirst.receipts.find((r) => r.label === 'pub-stale-4th')
    assert.equal(resFullOutcome.ok, true)
    assert.equal(pub4thOutcome.ok, false)
    assert.equal(pub4thOutcome.errorCode, 'MEMEX_TOPIC_CONFLICT')
    assert.equal(pub4thOutcome.currentTopicRevision, resFullOutcome.revision)
    assert.deepEqual(pub4thOutcome.competingIds, [resFullOutcome.recordId])

    const finalStore = new LocalStoreCore({ root, capacityTokens: 1_000_000 })
    try {
      for (const oldBranchId of all3Ids) {
        assert.equal(finalStore.get(oldBranchId).status, 'superseded', `resolved branch ${oldBranchId} must be superseded`)
      }
      const activeFinal = findActiveTopicRecords(finalStore, {
        workspaceKey: v1Flag.workspaceKey,
        topicKey: 'contract:auth-flag',
      })
      assert.equal(activeFinal.length, 1)
      assert.equal(activeFinal[0].id, resFullOutcome.recordId)
      assert.equal(Boolean(activeFinal[0].provenance?.conflictUnresolved), false)
    } finally {
      finalStore.close()
    }
    assertStoreAndDiskConsistent(root, v1Flag.workspaceKey)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MR-02 + MR-04: fault injection at every transaction step, duplicate-id tx guard, and SIGKILL / residual .file-transactions crash recovery preserve 100% atomicity', () => {
  const dir = makeTempDir('mr02-faults-and-sigkill')
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(project, { recursive: true })

  const mem = new AgentMemory({ root, cwd: project, sessionId: 'sess-fault', levels: ['l2', 'l3'] })
  try {
    // Seed parent v1 and a concurrent peer v1Peer so publish exercises BOTH parent supersede AND conflict peer flagging!
    const v1 = mem.writeProjectShared({
      projectRole: 'interface_contract',
      topicKey: 'contract:tx-atomic',
      contractVersion: 'v1',
      title: 'Atomic contract v1',
      body: 'Body v1 original.',
    }).record
    const peer = mem.writeProjectShared({
      projectRole: 'interface_contract',
      topicKey: 'contract:tx-atomic',
      contractVersion: 'v1-peer',
      title: 'Atomic contract peer',
      body: 'Body peer original.',
    }).record

    const workspaceKey = mem.workspaceKey
    const snapshotBefore = () => {
      const c1 = mem.store.get(v1.id)
      const c2 = mem.store.get(peer.id)
      return {
        v1Status: c1.status,
        v1Rev: c1.revision,
        v1Body: c1.body,
        v1Path: c1.path,
        peerStatus: c2.status,
        peerRev: c2.revision,
        peerProv: c2.provenance,
        totalRecords: mem.store.database().prepare('SELECT COUNT(*) AS n FROM records WHERE workspace_key = ?').get(workspaceKey).n,
      }
    }
    const baseline = snapshotBefore()

    // 1. In-process exception fault injection across every step + _faultBeforeCommit
    for (const step of ['after_check', 'after_parent_supersede', 'after_conflict_flag', 'after_new_record_write', 'before_commit']) {
      assert.throws(
        () => mem.writeProjectShared({
          projectRole: 'interface_contract',
          topicKey: 'contract:tx-atomic',
          contractVersion: `v2-fail-${step}`,
          supersedes: [v1.id],
          onConflict: 'flag',
          title: `Should rollback at ${step}`,
          body: `Body that must rollback at ${step}.`,
          _faultHook: (currentStep) => {
            if (currentStep === step) {
              const err = new Error(`injected fault at ${step}`)
              err.code = 'TEST_INJECTED_FAULT'
              throw err
            }
          },
        }),
        (err) => err?.code === 'TEST_INJECTED_FAULT',
      )
      assert.deepEqual(snapshotBefore(), baseline, `state drifted after rollback at step="${step}"`)
      assertStoreAndDiskConsistent(root, workspaceKey)
    }

    // Explicit _faultBeforeCommit boolean option test on resolveProjectConflict
    assert.throws(
      () => mem.resolveProjectConflict({
        topicKey: 'contract:tx-atomic',
        resolvesRecordIds: [v1.id, peer.id],
        contractVersion: 'v2-fail-opt',
        title: 'Should rollback via _faultBeforeCommit',
        body: 'Unified body that must rollback.',
        _faultBeforeCommit: true,
      }),
      (err) => err?.code === 'MEMEX_FAULT_BEFORE_COMMIT',
    )
    assert.deepEqual(snapshotBefore(), baseline, 'resolveProjectConflict must leave zero partial supersedes on _faultBeforeCommit')

    // 2. Duplicate record.id staging guard within one store.transactRecords rolls back entire tx
    assert.throws(
      () => mem.store.transactRecords((tx) => {
        tx.setStatus(v1.id, 'superseded', { workspaceKey, scopes: ['workspace'] })
        // Second write to the SAME record ID inside the same transaction must throw MEMEX_DUPLICATE_TX_WRITE
        tx.setStatus(v1.id, 'active', { workspaceKey, scopes: ['workspace'] })
      }),
      (err) => err?.code === 'MEMEX_DUPLICATE_TX_WRITE',
    )
    assert.deepEqual(snapshotBefore(), baseline, 'MEMEX_DUPLICATE_TX_WRITE must rollback earlier writes in same transaction')
    mem.close()

    // 3. Real OS SIGKILL mid-transaction leaving uncommitted .file-transactions manifests on disk!
    for (const [operation, killAtStep] of [
      ['publish', 'after_parent_supersede'],
      ['publish', 'before_commit'],
      ['resolve', 'after_parent_supersede'],
      ['resolve', 'before_commit'],
    ]) {
      const args = operation === 'resolve'
        ? {
            topicKey: 'contract:tx-atomic',
            resolvesRecordIds: [v1.id, peer.id],
            contractVersion: 'v3-killed',
            title: `Killed resolve at ${killAtStep}`,
            body: 'Killed resolve body.',
          }
        : {
            projectRole: 'interface_contract',
            topicKey: 'contract:tx-atomic',
            contractVersion: 'v2-killed',
            supersedes: [v1.id],
            onConflict: 'flag',
            title: `Killed publish at ${killAtStep}`,
            body: 'Killed publish body.',
          }

      const crashed = spawnSync(process.execPath, ['--import', REGISTER_PATH, SELF_PATH], {
        env: {
          ...process.env,
          MEMEX_MR_P0_WORKER: '1',
          MEMEX_WORKER_PAYLOAD: JSON.stringify({
            action: 'sigkill-at-step',
            root,
            cwd: project,
            sessionId: 'sess-crash',
            operation,
            killAtStep,
            args,
          }),
        },
        encoding: 'utf8',
        timeout: 15_000,
      })
      assert.equal(crashed.signal, 'SIGKILL', `expected SIGKILL for ${operation}@${killAtStep}, stderr=${crashed.stderr}`)

      // Verify uncommitted .file-transactions manifests actually exist on disk right after SIGKILL!
      const txDir = join(root, '.file-transactions')
      assert.equal(existsSync(txDir), true)
      const leftoverManifests = readdirSync(txDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && existsSync(join(txDir, e.name, 'manifest.json')))
      assert.ok(leftoverManifests.length >= 1, `SIGKILL at ${operation}@${killAtStep} must leave uncommitted file-transaction manifests to test recovery`)

      // Reopen store via new LocalStoreCore(...).ensure() -> triggers recoverOnOpen!
      const cardsAfterRecovery = assertStoreAndDiskConsistent(root, workspaceKey)
      assert.equal(cardsAfterRecovery.length, 2, `crash at ${operation}@${killAtStep} must recover exact 2 original records`)
      const recV1 = cardsAfterRecovery.find((c) => c.id === v1.id)
      const recPeer = cardsAfterRecovery.find((c) => c.id === peer.id)
      assert.equal(recV1.status, 'active', `v1 must never be half-superseded after crash at ${operation}@${killAtStep}`)
      assert.equal(recPeer.status, 'active', `peer must never be half-superseded after crash at ${operation}@${killAtStep}`)
      assert.equal(recV1.revision, baseline.v1Rev)
      assert.equal(recPeer.revision, baseline.peerRev)
    }

    // 4. Synthetic lingering uncommitted .file-transactions manifest + subsequent clean resolve commit
    const syntheticOpId = randomUUID()
    const synDir = join(root, '.file-transactions', syntheticOpId)
    mkdirSync(synDir, { recursive: true, mode: 0o700 })
    const synTarget = join(root, 'records', workspaceKey, 'mem_orphan_crash.md')
    writeFileSync(join(synDir, 'stage.md'), '---\nid: "mem_orphan_crash"\n---\norphan staged body\n', { mode: 0o600 })
    writeFileSync(join(synDir, 'manifest.json'), `${JSON.stringify({
      version: 1,
      opId: syntheticOpId,
      kind: 'write',
      id: 'mem_orphan_crash',
      oldPath: null,
      oldHash: null,
      newPath: synTarget,
      ownedTarget: false,
    })}\n`, { mode: 0o600 })

    const reopenedStore = new LocalStoreCore({ root, capacityTokens: 1_000_000 }).ensure()
    assert.equal(reopenedStore.get('mem_orphan_crash'), undefined)
    reopenedStore.close()

    // Finally confirm a healthy resolve succeeds cleanly after all crash recoveries
    const memClean = new AgentMemory({ root, cwd: project, sessionId: 'sess-clean', levels: ['l2', 'l3'] })
    try {
      const resolved = memClean.resolveProjectConflict({
        topicKey: 'contract:tx-atomic',
        resolvesRecordIds: [v1.id, peer.id],
        contractVersion: 'v3-clean',
        title: 'Cleanly reconciled v3',
        body: 'Reconciled after crash tests.',
      })
      assert.deepEqual(resolved.resolvedRecordIds.sort(), [v1.id, peer.id].sort())
      assert.equal(memClean.store.get(v1.id).status, 'superseded')
      assert.equal(memClean.store.get(peer.id).status, 'superseded')
      assert.equal(memClean.store.get(resolved.record.id).status, 'active')
    } finally {
      memClean.close()
    }
    assertStoreAndDiskConsistent(root, workspaceKey)
  } finally {
    try { mem.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── 3. MR-03 Lock Ownership, Dead-PID Reclamation & 3-Process Handoff Claim ─

test('MR-03: active slow lock holder is never preempted past timeoutMs/staleMs, dead-PID lock is reclaimed safely under 4-process barrier contention, and 3-process barrier claim elects strictly 1 owner with idempotent re-entry', async () => {
  const dir = makeTempDir('mr03-locks-and-claim')
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(project, { recursive: true })

  try {
    const lockPath = join(dir, 'locks', 'shared-lease.lock')
    const acquiredFile = join(dir, 'locks', 'holder-acquired.json')
    mkdirSync(join(dir, 'locks'), { recursive: true })

    // 3A. Slow active holder holds lock for 450ms (> waiter staleMs=50ms and > waiter timeoutMs=120ms)
    const slowHolder = spawn(process.execPath, ['--import', REGISTER_PATH, SELF_PATH], {
      env: {
        ...process.env,
        MEMEX_MR_P0_WORKER: '1',
        MEMEX_WORKER_PAYLOAD: JSON.stringify({
          action: 'lock-hold',
          lockPath,
          acquiredFile,
          holdMs: 450,
          lockOptions: { timeoutMs: 1000, staleMs: 500 },
        }),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let holderStdout = ''
    let holderStderr = ''
    slowHolder.stdout.on('data', (c) => { holderStdout += c })
    slowHolder.stderr.on('data', (c) => { holderStderr += c })

    const waitAcqDeadline = Date.now() + 5000
    while (!existsSync(acquiredFile)) {
      if (Date.now() >= waitAcqDeadline) throw new Error('Timed out waiting for slowHolder to acquire lock')
      await new Promise((r) => setTimeout(r, 5))
    }
    const holderMeta = JSON.parse(readFileSync(acquiredFile, 'utf8').trim())
    assert.equal(holderMeta.pid, slowHolder.pid)

    // Wait 80ms so lock age exceeds waiter's staleMs=50ms while holder PID is STILL ALIVE!
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(isPidAlive(slowHolder.pid), true)

    let waiterRan = false
    assert.throws(
      () => withExclusiveFileLockSync(lockPath, () => {
        waiterRan = true
      }, { timeoutMs: 110, staleMs: 50, pollMs: 4 }),
      (err) => err?.code === 'ELOCKTIMEOUT' && err?.retryable === true && err?.holderPid === slowHolder.pid,
    )
    assert.equal(waiterRan, false, 'waiter must never enter critical section while live holder holds lock')
    assert.equal(existsSync(lockPath), true, 'live holder lock file must still exist after waiter ELOCKTIMEOUT')
    assert.equal(statSync(lockPath).ino, holderMeta.ino, 'live holder lock inode must be unchanged')
    assert.equal(JSON.parse(readFileSync(lockPath, 'utf8').trim()).token, holderMeta.owner.token)

    await new Promise((resolveExit) => slowHolder.once('close', resolveExit))
    const holderResult = JSON.parse(holderStdout.trim() || '{}')
    assert.equal(holderResult.ok, true, holderStderr)
    assert.equal(holderResult.stillExistsBeforeRelease, true)
    assert.equal(holderResult.inoBeforeRelease, holderMeta.ino)
    assert.equal(existsSync(lockPath), false, 'slow holder must remove its own lock cleanly on exit')

    // 3B. Crashed child process (SIGKILL while holding lock) leaves dead-PID lock;
    // 4 barrier-synchronized waiters race simultaneously while winner holds 240ms > timeoutMs=100ms ->
    // strictly 1 new winner acquires lock and 3 waiters get ELOCKTIMEOUT without stealing winner's lock!
    const deadAcqFile = join(dir, 'locks', 'dead-acquired.json')
    const crashedHolder = spawnSync(process.execPath, ['--import', REGISTER_PATH, SELF_PATH], {
      env: {
        ...process.env,
        MEMEX_MR_P0_WORKER: '1',
        MEMEX_WORKER_PAYLOAD: JSON.stringify({
          action: 'lock-hold',
          lockPath,
          acquiredFile: deadAcqFile,
          sigkillWhileHolding: true,
        }),
      },
      encoding: 'utf8',
      timeout: 10_000,
    })
    assert.equal(crashedHolder.signal, 'SIGKILL')
    assert.equal(existsSync(lockPath), true)
    const crashedMeta = JSON.parse(readFileSync(deadAcqFile, 'utf8').trim())
    assert.equal(isPidAlive(crashedMeta.pid), false, 'SIGKILLed holder PID must be dead')

    // Wait 60ms so dead lock age exceeds staleMs=40ms
    await new Promise((r) => setTimeout(r, 60))

    const reclaimExclusiveRace = await runBarrierWorkers(join(dir, 'barrier-dead-lock-reclaim-1'), [
      1, 2, 3, 4,
    ].map((idx) => ({
      action: 'barrier-lock-waiter',
      label: `reclaimer-${idx}`,
      lockPath,
      holdMs: 240,
      lockOptions: { timeoutMs: 90, staleMs: 40, pollMs: 4 },
    })))

    const reclaimWinners = reclaimExclusiveRace.receipts.filter((r) => r.ok)
    const reclaimTimeouts = reclaimExclusiveRace.receipts.filter((r) => !r.ok)
    assert.equal(reclaimWinners.length, 1, 'strictly 1 waiter may win dead-PID lock when holdMs > timeoutMs')
    assert.equal(reclaimTimeouts.length, 3, 'remaining 3 concurrent reclaimers must fail cleanly with ELOCKTIMEOUT')
    for (const loser of reclaimTimeouts) {
      assert.equal(loser.errorCode, 'ELOCKTIMEOUT')
      assert.equal(loser.retryable, true)
      assert.equal(loser.holderPid, reclaimWinners[0].pid, 'timed-out waiters must observe the single new live winner PID')
    }
    assert.equal(existsSync(lockPath), false, 'winning reclaimer must clean up lock file on completion')

    // Also verify when timeoutMs is generous (1500ms) and holdMs=20ms after another dead-PID crash,
    // all 4 barrier waiters serialize cleanly with zero temporal overlap!
    const deadAcqFile2 = join(dir, 'locks', 'dead-acquired-2.json')
    const crashedHolder2 = spawnSync(process.execPath, ['--import', REGISTER_PATH, SELF_PATH], {
      env: {
        ...process.env,
        MEMEX_MR_P0_WORKER: '1',
        MEMEX_WORKER_PAYLOAD: JSON.stringify({
          action: 'lock-hold',
          lockPath,
          acquiredFile: deadAcqFile2,
          sigkillWhileHolding: true,
        }),
      },
      encoding: 'utf8',
      timeout: 10_000,
    })
    assert.equal(crashedHolder2.signal, 'SIGKILL')
    await new Promise((r) => setTimeout(r, 60))

    const reclaimSerialRace = await runBarrierWorkers(join(dir, 'barrier-dead-lock-reclaim-2'), [
      1, 2, 3, 4,
    ].map((idx) => ({
      action: 'barrier-lock-waiter',
      label: `serial-reclaimer-${idx}`,
      lockPath,
      holdMs: 20,
      lockOptions: { timeoutMs: 1500, staleMs: 40, pollMs: 3 },
    })))

    assert.equal(reclaimSerialRace.receipts.every((r) => r.ok), true)
    const sortedByEnter = [...reclaimSerialRace.receipts].sort((a, b) => a.enterMs - b.enterMs)
    for (let i = 1; i < sortedByEnter.length; i += 1) {
      assert.ok(
        sortedByEnter[i - 1].exitMs <= sortedByEnter[i].enterMs,
        `critical sections overlapped between ${sortedByEnter[i - 1].label} and ${sortedByEnter[i].label}`,
      )
    }
    assert.equal(existsSync(lockPath), false)

    // 3B-extra. Fresh incomplete/half-written lockfile is NEVER prematurely deleted, while stale (>staleMs) crashed incomplete lockfile IS reclaimed
    writeFileSync(lockPath, '{"pid":') // truncated mid-write JSON without trailing newline
    const partialIno = statSync(lockPath).ino
    assert.throws(
      () => withExclusiveFileLockSync(lockPath, () => 'must-not-steal-fresh-partial', { timeoutMs: 40, staleMs: 5000, pollMs: 4 }),
      (err) => err?.code === 'ELOCKTIMEOUT' && err?.retryable === true,
    )
    assert.equal(existsSync(lockPath), true, 'brand-new incomplete lockfile must not be deleted during initialization window')
    assert.equal(statSync(lockPath).ino, partialIno)

    // Once incomplete lockfile exceeds staleMs (e.g. creator crashed before finishing writeFileSync), it is safely reclaimed
    await new Promise((r) => setTimeout(r, 60))
    const reclaimedPartial = withExclusiveFileLockSync(
      lockPath,
      () => 'reclaimed-crashed-partial',
      { timeoutMs: 300, staleMs: 30, pollMs: 4 },
    )
    assert.equal(reclaimedPartial, 'reclaimed-crashed-partial')
    assert.equal(existsSync(lockPath), false)

    // 3C. 3-process pre-lock barrier claimProjectHandoff race + idempotent re-entry
    const seedMem = new AgentMemory({ root, cwd: project, sessionId: 'sess-dispatcher', levels: ['l2', 'l3'] })
    let handoff
    try {
      handoff = seedMem.writeProjectShared({
        projectRole: 'handoff_blocker',
        topicKey: 'handoff:storage-migration',
        title: 'Run WAL migration dry-run',
        body: 'Verify WAL recovery before tagging release.',
      }).record
    } finally {
      seedMem.close()
    }

    const claimRace = await runBarrierWorkers(join(dir, 'barrier-claim-3way'), [
      'sess-worker-1',
      'sess-worker-2',
      'sess-worker-3',
    ].map((sessionId) => ({
      action: 'barrier-claim',
      root,
      cwd: project,
      sessionId,
      label: sessionId,
      args: {
        handoffRecordId: handoff.id,
        claimNote: `Claimed by ${sessionId}`,
      },
    })))

    const claimWinners = claimRace.receipts.filter((r) => r.ok)
    const claimLosers = claimRace.receipts.filter((r) => !r.ok)
    assert.equal(claimWinners.length, 1, 'strictly 1 subprocess must win handoff claim')
    assert.equal(claimLosers.length, 2, 'strictly 2 subprocesses must receive MEMEX_HANDOFF_ALREADY_CLAIMED')

    const winnerSession = claimWinners[0].sessionId
    assert.equal(claimWinners[0].result.claimedBySession, winnerSession)
    assert.equal(claimWinners[0].result.alreadyOwnedByCaller, false)
    assert.equal(claimWinners[0].revision, handoff.revision + 1)

    for (const loser of claimLosers) {
      assert.equal(loser.errorCode, 'MEMEX_HANDOFF_ALREADY_CLAIMED')
      assert.equal(loser.claimedBySession, winnerSession)
    }

    // Idempotent re-entry by the winning session
    const winnerMem = new AgentMemory({ root, cwd: project, sessionId: winnerSession, levels: ['l2', 'l3'] })
    try {
      const retrySame = winnerMem.claimProjectHandoff({
        handoffRecordId: handoff.id,
        claimNote: `Claimed by ${winnerSession}`,
      })
      assert.equal(retrySame.alreadyOwnedByCaller, true)
      assert.equal(retrySame.claimedBySession, winnerSession)
      assert.equal(retrySame.record.revision, claimWinners[0].revision, 'idempotent re-claim with unchanged note must not churn revision')

      const retryUpdatedNote = winnerMem.claimProjectHandoff({
        handoffRecordId: handoff.id,
        claimNote: `Updated note by ${winnerSession}`,
      })
      assert.equal(retryUpdatedNote.alreadyOwnedByCaller, true)
      assert.equal(retryUpdatedNote.record.provenance.coordination.claimNote, `Updated note by ${winnerSession}`)

      // Resolved handoff rejects future claims with MEMEX_HANDOFF_INACTIVE
      winnerMem.setStatus(handoff.id, 'resolved')
      assert.throws(
        () => winnerMem.claimProjectHandoff({ handoffRecordId: handoff.id }),
        (err) => err?.code === 'MEMEX_HANDOFF_INACTIVE',
      )
    } finally {
      winnerMem.close()
    }

    assertStoreAndDiskConsistent(root, handoff.workspaceKey)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
