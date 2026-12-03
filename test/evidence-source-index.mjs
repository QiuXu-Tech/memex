import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { AgentMemory } from '../packages/memex-core/lib/engine.js'

const source = 'fixture://source-index'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'memex-evidence-index-'))
  const engines = []
  const reader = (options = {}) => {
    const engine = new AgentMemory({
      root, cwd: root, workspaceKey: 'workspace-a', sessionId: 'reader',
      levels: ['l2', 'l3'], ...options,
    })
    engines.push(engine)
    return engine
  }
  t.after(() => {
    for (const engine of engines) engine.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, reader }
}

function write(engine, id, options = {}) {
  const { version = 'v2', evidence = {}, ...record } = options
  return engine.write({
    id, kind: 'fact', scope: 'workspace', title: 'Ledger',
    summary: 'Orchid 231 ms', body: 'Orchid 231 ms', ...record,
    provenance: { evidence: { source, version, ...evidence } },
  })
}

const ids = (engine, query, options = {}) => engine.search({
  query, evidenceSearch: true, ...options,
}).hits.map(card => card.id)

function tiedRecords(t, engine, title = 'Ledger') {
  t.mock.method(Date, 'now', () => 1800000000000)
  // More rows than every tested candidate cap. Version order is deliberately
  // opposite to insertion order; metadata must not change tied FTS candidates.
  for (let i = 0; i < 120; i += 1) {
    write(engine, `row-${String(i).padStart(3, '0')}`, { title, version: i < 60 ? 'z' : 'a' })
  }
}

test('source-scoped ranked fallback preserves tied candidates across versions beyond the cap', t => {
  const { reader } = fixture(t)
  const engine = reader()
  tiedRecords(t, engine)
  // These have no title conjunction hit, so they all exercise the FTS retry.
  for (const query of ['Orchid', 'Orchid "231 ms"', '"231 ms"']) {
    for (const limit of [1, 2, 5]) {
      const expected = Array.from({ length: limit }, (_, i) => `row-${String(i).padStart(3, '0')}`)
      assert.deepEqual(ids(engine, query, { limit }), expected, `unscoped ${query}, limit=${limit}`)
      assert.deepEqual(ids(engine, query, { source, limit }), expected, `source ${query}, limit=${limit}`)
    }
  }
})

test('an exact source version filters before bounded ranked fallback', t => {
  const { reader } = fixture(t)
  const engine = reader()
  tiedRecords(t, engine)
  assert.deepEqual(ids(engine, 'Orchid', { source, version: 'a', limit: 5 }),
    ['row-060', 'row-061', 'row-062', 'row-063', 'row-064'])
  assert.deepEqual(ids(engine, 'Orchid', { source, version: 'z', limit: 5 }),
    ['row-000', 'row-001', 'row-002', 'row-003', 'row-004'])
  assert.deepEqual(ids(engine, 'Orchid', { source, version: 'missing' }), [])
})

test('source-scoped title matches preserve bounded insertion order across versions', t => {
  const { reader } = fixture(t)
  const engine = reader()
  tiedRecords(t, engine, 'Orchid ledger')
  for (const limit of [1, 2, 5]) {
    const expected = Array.from({ length: limit }, (_, i) => `row-${String(i).padStart(3, '0')}`)
    assert.deepEqual(ids(engine, 'Orchid ledger', { limit }), expected)
    assert.deepEqual(ids(engine, 'Orchid ledger', { source, limit }), expected)
  }
})

test('indexed title and fallback queries retain workspace, session, version and validity boundaries', t => {
  const { reader } = fixture(t)
  const engine = reader()
  const foreignWorkspace = reader({ workspaceKey: 'workspace-b' })
  const foreignSession = reader({ sessionId: 'private' })
  write(foreignWorkspace, 'foreign-workspace')
  write(foreignSession, 'foreign-session', { scope: 'session' })
  write(engine, 'other-source', { evidence: { source: 'fixture://other' } })
  write(engine, 'past', { evidence: { validUntil: '2020-01-01T00:00:00.000Z' } })
  write(engine, 'superseded', { status: 'superseded' })
  write(engine, 'old-version', { version: 'v1' })
  write(engine, 'visible', { scope: 'session' })
  for (const query of ['Ledger', 'Orchid', 'Orchid "231 ms"']) {
    assert.deepEqual(ids(engine, query, { source, version: 'v2' }), ['visible'])
    assert.deepEqual(ids(engine, query, { source, version: 'v1' }), ['old-version'])
    assert.deepEqual(ids(engine, query, { source, version: 'v2', includeExpired: true }).sort(), ['past', 'visible'])
    assert.deepEqual(ids(engine, query, { source, version: 'v2', status: 'superseded' }), ['superseded'])
    assert.deepEqual(ids(engine, query, { source: 'fixture://absent' }), [])
    assert.deepEqual(ids(engine, query).sort(), ['old-version', 'other-source', 'visible'])
  }
  assert.equal(engine.open({ id: 'foreign-workspace' }), undefined)
  assert.equal(engine.open({ id: 'foreign-session' }), undefined)
})

test('opening a pre-index archive preserves hot and cold originals and tolerates legacy provenance', t => {
  const { root, reader } = fixture(t)
  const engine = reader()
  const hotBody = 'Orchid hot original: 桂花 🌿\nreceipt = 231 ms'
  const coldBody = 'Orchid cold original: 桂花 🌿\nreceipt = 447 ms'
  const hot = write(engine, 'hot-original', { body: hotBody })
  write(engine, 'cold-original', { body: coldBody })
  const cold = engine.store.archiveCold('cold-original')
  write(engine, 'legacy-provenance')
  const before = [hot, cold].map(card => readFileSync(card.path))
  engine.close()
  const legacy = new DatabaseSync(join(root, 'index.db'))
  try {
    legacy.exec('DROP INDEX records_evidence_source_index')
    legacy.prepare('UPDATE records SET provenance_json = ? WHERE id = ?').run('not-json', 'legacy-provenance')
  } finally {
    legacy.close()
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const reopened = reader()
    assert.deepEqual(ids(reopened, 'Orchid', { source, version: 'v2' }).sort(), ['cold-original', 'hot-original'])
    assert.equal(reopened.open({ id: 'hot-original' }).body, hotBody)
    assert.equal(reopened.open({ id: 'cold-original' }).body, coldBody)
    assert.equal(reopened.open({ id: 'cold-original' }).cold, true)
    assert.ok(ids(reopened, 'Orchid').includes('legacy-provenance'))
    assert.deepEqual([hot, cold].map(card => readFileSync(card.path)), before)
    reopened.close()
  }
})

test('cached scoped queries follow source and version updates and removal', t => {
  const { reader } = fixture(t)
  const engine = reader()
  write(engine, 'moving-record', { version: 'v1' })
  const find = (target, version) => ids(engine, 'Orchid', { source: target, version })
  assert.deepEqual(find(source, 'v1'), ['moving-record'])
  assert.deepEqual(find('fixture://new-source', 'v2'), [])
  write(engine, 'moving-record', { version: 'v2', evidence: { source: 'fixture://new-source' } })
  assert.deepEqual(find(source, 'v1'), [])
  assert.deepEqual(find('fixture://new-source', 'v2'), ['moving-record'])
  assert.deepEqual(find('fixture://new-source', 'v1'), [])
  assert.equal(engine.forget('moving-record'), true)
  assert.deepEqual(find('fixture://new-source', 'v2'), [])
  assert.deepEqual(ids(engine, 'Orchid'), [])
})
