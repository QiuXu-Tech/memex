import assert from 'node:assert/strict'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgentMemory } from '../packages/memex-core/lib/engine.js'
import { createEvidenceReader } from '../packages/memex-core/lib/evidence-reader.js'
import { LocalStoreCore } from '../packages/memex-core/lib/store.js'

test('T07-1: per-request reader deduplicates retrieval + verification reads by revision, enforces 32-record / 8MiB verification quota, and preserves 33rd-record verify-off hit', t => {
  const dir = mkdtempSync(join(tmpdir(), 'memex-t07-1-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const engine = new AgentMemory({ root: dir, cwd: dir, workspaceKey: 'ws-t07', sessionId: 'sess-t07', levels: ['l3'] })
  try {
    // 1. Write 35 records under one source; record #33 (index 32) holds the body-only quote match!
    for (let i = 0; i < 35; i += 1) {
      engine.write({
        id: `rec-35-${String(i).padStart(2, '0')}`,
        kind: 'fact',
        scope: 'workspace',
        title: `Helios Pipeline operational record`,
        summary: `Helios Pipeline batch summary`,
        body: i === 33
          ? 'Helios Pipeline exact quote "needle-at-34th-record" listen port is 8099.'
          : `Helios Pipeline routine body note ${i} without quote.`,
        createdAt: 1_700_000_000_000 + (100 - i),
        provenance: { evidence: { source: 'src://helios/batch', version: 'v1' } },
      })
    }

    // Verify-OFF: 34th record (index 33, > 32!) MUST still be found and never truncated by verification budget!
    const verifyOff = engine.search({
      query: '"needle-at-34th-record" Helios Pipeline',
      source: 'src://helios/batch',
      evidenceSearch: true,
      verifyEvidence: false,
      limit: 5,
    })
    assert.deepEqual(verifyOff.hits.map((h) => h.id), ['rec-35-33'])

    // Same revision accessed in retrieval + verification reads disk ONLY ONCE!
    const statsOut = {}
    const dedupRes = engine.search({
      query: '"needle-at-34th-record" Helios Pipeline',
      source: 'src://helios/batch',
      evidenceSearch: true,
      verifyEvidence: true,
      limit: 5,
      _readerStatsOut: statsOut,
    })
    assert.equal(dedupRes.verification.status, 'supported')
    assert.deepEqual(dedupRes.verification.acceptedIds, ['rec-35-33'])
    assert.ok(statsOut.reusedReads >= 1, `Expected >=1 reused cached read between retrieval and verification, got ${JSON.stringify(statsOut)}`)
    assert.equal(statsOut.readsByRecord['rec-35-33'], 1, 'Target record must be read from disk only once across retrieval + verification')

    // Direct reader budget checks: 32 unique verification records cap & byte size precheck
    const smallCapReader = createEvidenceReader({
      store: engine.store,
      request: { workspaceKey: 'ws-t07', scopes: ['workspace'] },
      maxVerificationRecords: 2,
      maxVerificationBytes: 1024 * 1024,
    })
    assert.equal(smallCapReader.read('rec-35-00', { phase: 'verification' }).status, 'ok')
    assert.equal(smallCapReader.read('rec-35-00', { phase: 'verification' }).status, 'ok') // same ID reused
    assert.equal(smallCapReader.read('rec-35-01', { phase: 'verification' }).status, 'ok')
    // 3rd distinct verification record hits maxVerificationRecords=2 even if pre-cached in retrieval!
    assert.equal(smallCapReader.read('rec-35-02', { phase: 'retrieval' }).status, 'ok')
    assert.equal(smallCapReader.read('rec-35-02', { phase: 'verification' }).status, 'budget_exhausted')
    smallCapReader.close()

    // Byte precheck rejects oversized file before reading
    const tinyByteReader = createEvidenceReader({
      store: engine.store,
      request: { workspaceKey: 'ws-t07', scopes: ['workspace'] },
      maxVerificationRecords: 32,
      maxVerificationBytes: 10,
    })
    const byteExhausted = tinyByteReader.read('rec-35-00', { phase: 'verification' })
    assert.equal(byteExhausted.status, 'budget_exhausted')
    assert.equal(tinyByteReader.stats().uniqueDiskReads, 0, 'File size precheck must reject before reading bytes from disk')
    tinyByteReader.close()
  } finally {
    engine.close()
  }
})

test('T07-2: fault injection between metadata and body read handles update, ABA, archiveCold, restoreCold, forget, and DB replacement without mixed revision support', t => {
  const dir = mkdtempSync(join(tmpdir(), 'memex-t07-2-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LocalStoreCore({ root: dir, capacityTokens: 100_000_000 })
  try {
    const rec = store.write({
      id: 'rec-race',
      kind: 'fact',
      workspaceKey: 'ws-race',
      scope: 'workspace',
      title: 'Race target port',
      summary: 'Port 7001',
      body: 'Race target port is 7001.',
      provenance: { evidence: { source: 'src://race/1', version: 'v1' } },
    })
    const initialRev = rec.revision

    // 1. Concurrent update once mid-read -> retries and returns consistent new revision + new body!
    let injectedUpdate = false
    const readerUpdate = createEvidenceReader({
      store,
      request: { workspaceKey: 'ws-race', scopes: ['workspace'] },
      faultHook: ({ stage }) => {
        if (stage === 'after_file_read' && !injectedUpdate) {
          injectedUpdate = true
          store.write({
            id: 'rec-race',
            kind: 'fact',
            workspaceKey: 'ws-race',
            scope: 'workspace',
            title: 'Race target port',
            summary: 'Port 7002',
            body: 'Race target port is 7002.',
            provenance: { evidence: { source: 'src://race/1', version: 'v2' } },
          })
        }
      },
    })
    const rUpd = readerUpdate.read('rec-race', { phase: 'verification' })
    assert.equal(rUpd.status, 'ok')
    assert.ok(rUpd.revision > initialRev)
    assert.equal(rUpd.body, 'Race target port is 7002.')
    assert.equal(rUpd.card.provenance.evidence.version, 'v2')
    readerUpdate.close()

    // 2. ABA update (7002 -> 7003 -> 7002 in same millisecond!) bumps revision twice and invalidates old cache
    const revBeforeAba = store.get('rec-race').revision
    const readerAba = createEvidenceReader({ store, request: { workspaceKey: 'ws-race', scopes: ['workspace'] } })
    assert.equal(readerAba.read('rec-race', { phase: 'verification' }).revision, revBeforeAba)
    store.write({ id: 'rec-race', kind: 'fact', workspaceKey: 'ws-race', scope: 'workspace', title: 'Race target port', body: 'Race target port is 7003.' })
    store.write({ id: 'rec-race', kind: 'fact', workspaceKey: 'ws-race', scope: 'workspace', title: 'Race target port', body: 'Race target port is 7002.' })
    const afterAba = readerAba.read('rec-race', { phase: 'verification' })
    assert.equal(afterAba.status, 'ok')
    assert.equal(afterAba.revision, revBeforeAba + 2)
    assert.equal(readerAba.stats().uniqueDiskReads, 2, 'ABA revision bump must invalidate stale cached revision')
    readerAba.close()

    // 3. archiveCold and restoreCold mid-read retry cleanly and bump revision
    let movedCold = false
    const readerCold = createEvidenceReader({
      store,
      request: { workspaceKey: 'ws-race', scopes: ['workspace'] },
      faultHook: ({ stage }) => {
        if (stage === 'before_file_read' && !movedCold) {
          movedCold = true
          store.archiveCold('rec-race')
        }
      },
    })
    const rCold = readerCold.read('rec-race', { phase: 'verification' })
    assert.equal(rCold.status, 'ok')
    assert.equal(rCold.card.cold, true)
    assert.equal(rCold.body, 'Race target port is 7002.')
    readerCold.close()

    let restoredHot = false
    const readerRestore = createEvidenceReader({
      store,
      request: { workspaceKey: 'ws-race', scopes: ['workspace'] },
      faultHook: ({ stage }) => {
        if (stage === 'before_file_read' && !restoredHot) {
          restoredHot = true
          store.restoreCold('rec-race', { workspaceKey: 'ws-race', scopes: ['workspace'] })
        }
      },
    })
    const rHot = readerRestore.read('rec-race', { phase: 'verification' })
    assert.equal(rHot.status, 'ok')
    assert.equal(rHot.card.cold, false)
    readerRestore.close()

    // 4. Persistent churn across all 3 attempts returns status='changed' (never mixed or empty support)
    const readerChurn = createEvidenceReader({
      store,
      request: { workspaceKey: 'ws-race', scopes: ['workspace'] },
      faultHook: ({ stage, attempt }) => {
        if (stage === 'after_file_read') {
          store.write({ id: 'rec-race', kind: 'fact', workspaceKey: 'ws-race', scope: 'workspace', title: 'Churn', body: `Churn ${attempt}` })
        }
      },
    })
    assert.equal(readerChurn.read('rec-race', { phase: 'verification' }).status, 'changed')
    readerChurn.close()

    // 5. Concurrent forget returns status='missing'
    const readerForget = createEvidenceReader({
      store,
      request: { workspaceKey: 'ws-race', scopes: ['workspace'] },
      faultHook: ({ stage }) => {
        if (stage === 'before_file_read') store.forget('rec-race', { workspaceKey: 'ws-race', scopes: ['workspace'] })
      },
    })
    assert.equal(readerForget.read('rec-race', { phase: 'verification' }).status, 'missing')
    readerForget.close()

    // 6. Database file replacement (simulated external restore swap) invalidates reader / throws closed-fail
    const otherDb = join(dir, 'replacement.db')
    writeFileSync(otherDb, '')
    renameSync(otherDb, join(dir, 'index.db'))
    const readerReplaced = createEvidenceReader({ store, request: { workspaceKey: 'ws-race', scopes: ['workspace'] } })
    assert.throws(() => readerReplaced.read('rec-race', { phase: 'verification' }), /database was replaced/i)
  } finally {
    store.close()
  }
})
