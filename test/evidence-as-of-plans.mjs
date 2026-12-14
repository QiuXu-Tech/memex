import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { before } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgentMemory } from '../packages/memex-core/lib/engine.js'

const register = fileURLToPath(new URL('./register.mjs', import.meta.url))
const server = fileURLToPath(new URL('../packages/memex-mcp/bin/server.mjs', import.meta.url))
const source = 'synthetic://w51/wide-ledger'
const narrow = 'synthetic://w51/narrow-ledger'
const observed = '2020-06-14T12:00:00.000Z'
const cutoff = '2020-06-15T12:00:00.000Z'
const later = '2020-06-16T12:00:00.000Z'
const nearCurrent = '2026-12-14T00:00:00.000Z'
const request = (label, query, overrides = {}) => ({ label, args: { query, source, asOf: cutoff, verifyEvidence: true, ...overrides } })
// Lexical queries exercise a source larger than the 32-row lexical threshold.
// Keep expectations independent of whichever plan the engine chooses.
const requests = [
  request('wide', 'cedar continuity', { limit: 3 }),
  request('tie-limit', 'cedar continuity', { limit: 2 }),
  request('version', 'cedar continuity', { version: 'v1' }),
  request('future-version', 'cedar continuity', { version: 'v2' }),
  request('narrow', 'cedar continuity', { source: narrow }),
  request('empty', 'cedar continuity', { asOf: '2020-06-13T12:00:00.000Z' }),
  request('cold', 'rowan attestation', { openTop: true }),
  request('expiry', 'birch certificate'),
  request('malformed', 'yew certificate'),
  request('near', 'maple register', { asOf: nearCurrent, version: 'v1' }),
  request('near-unversioned', 'maple register', { asOf: nearCurrent }),
  request('default', 'maple register', { asOf: undefined, version: 'v1' }),
]

let responses
before(() => {
  const temp = mkdtempSync(join(tmpdir(), 'memex-as-of-plans-'))
  const root = join(temp, 'store')
  const cwd = join(temp, 'workspace')
  const foreign = join(temp, 'foreign')
  const engines = []
  try {
    mkdirSync(cwd)
    mkdirSync(foreign)
    const make = (dir, sessionId) => {
      const engine = new AgentMemory({ root, cwd: dir, sessionId, levels: ['l2', 'l3'] })
      engines.push(engine)
      return engine
    }
    const local = make(cwd, 'reader')
    const otherWorkspace = make(foreign, 'reader')
    const otherSession = make(cwd, 'other')
    const write = (id, title, options = {}) => {
      const { engine = local, scope = 'workspace', version = 'v1', date = observed, validUntil, ref = source } = options
      engine.write({ id, title, kind: 'decision', scope, summary: title,
        body: `Original evidence for ${title}.`,
        provenance: { evidence: { source: ref, version, observedAt: date, ...(validUntil && { validUntil }) } } })
    }
    for (const id of ['cedar-z', 'cedar-b', 'cedar-a']) write(id, 'cedar continuity')
    for (let i = 0; i < 40; i++) {
      write(`later-${i}`, 'cedar continuity', { date: later, version: 'v2' })
    }
    write('cedar-outside', 'cedar continuity', { engine: otherWorkspace })
    write('cedar-private', 'cedar continuity', { engine: otherSession, scope: 'session' })
    write('cedar-other-source', 'cedar continuity', { ref: narrow })
    write('rowan-cold', 'rowan attestation', { validUntil: later })
    assert.equal(local.store.archiveCold('rowan-cold').cold, true)
    write('birch-expired', 'birch certificate', { validUntil: cutoff })
    write('yew-invalid', 'yew certificate')
    write('maple-live', 'maple register', { date: '2026-12-13T00:00:00.000Z' })
    const db = local.store.database()
    db.prepare('UPDATE records SET updated_at = ?').run(Date.parse(cutoff))
    // Simulate a legacy noncanonical observation that SQLite can normalize.
    db.prepare("UPDATE records SET provenance_json = json_set(provenance_json, '$.evidence.observedAt', ?) WHERE id = ?")
      .run('2020-02-30T12:00:00.000Z', 'yew-invalid')
    engines.forEach(engine => engine.close())

    const exchange = spawnSync(process.execPath,
      ['--import', register, server, '--cwd', cwd, '--root', root, '--session', 'reader', '--levels', 'l2,l3', '--evidence-search'], {
        encoding: 'utf8', timeout: 15_000,
        input: [
          { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'as-of-plan-test', version: '1' } } },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          ...requests.map(({ args }, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: 'memory_search', arguments: args } })),
        ].map(message => JSON.stringify(message) + '\n').join(''),
      })
    assert.ifError(exchange.error)
    assert.equal(exchange.status, 0, exchange.stderr)
    const lines = exchange.stdout.trim().split('\n').map(line => JSON.parse(line))
    const replies = new Map(lines.map(response => [response.id, response]))
    assert.equal(lines.length, requests.length + 1, exchange.stdout)
    assert.ok(replies.get(0)?.result?.protocolVersion, exchange.stdout)
    responses = Object.fromEntries(requests.map(({ label }, i) => [label, replies.get(i + 1)]))
  } finally {
    engines.forEach(engine => engine.close())
    rmSync(temp, { recursive: true, force: true })
  }
})

function expectIds(label, ids, acceptedIds = ids) {
  const response = responses[label]
  assert.ok(response?.result && !response.result.isError, JSON.stringify(response))
  const { hits, verification } = response.result.structuredContent
  assert.deepEqual(hits.map(hit => hit.id), ids, `${label}: ordered original candidates`)
  assert.deepEqual(verification.acceptedIds, acceptedIds, `${label}: ordered accepted originals (${verification.reason})`)
  assert.equal(verification.accepted, acceptedIds.length > 0, label)
  return response.result
}

test('wide source preserves ordered historical originals, excluding later and out-of-scope copies', () => {
  expectIds('wide', ['cedar-a', 'cedar-b', 'cedar-z'])
  // Verification inspects a wider set than the display limit.
  const limited = expectIds('tie-limit', ['cedar-a', 'cedar-b'], ['cedar-a', 'cedar-b', 'cedar-z'])
  assert.deepEqual(limited.structuredContent.verification.returnedAcceptedIds, ['cedar-a', 'cedar-b'])
})
test('exact version and narrow source preserve the same admission rules', () => {
  expectIds('version', ['cedar-a', 'cedar-b', 'cedar-z'])
  expectIds('future-version', [])
  expectIds('narrow', ['cedar-other-source'])
  expectIds('empty', [])
})
test('cold original can be accepted and opened before expiry', () => {
  const response = expectIds('cold', ['rowan-cold'])
  assert.match(response.content[0].text, /Original evidence for rowan attestation\./)
})
test('expiry equality and a malformed legacy calendar date are excluded', () => {
  expectIds('expiry', [])
  expectIds('malformed', [])
})
test('near-current cutoff and omitted cutoff agree on the permanent record', () => {
  expectIds('near', ['maple-live'])
  expectIds('default', ['maple-live'])
})

test('wide unversioned search abstains when conflict coverage is incomplete', () => {
  const { structuredContent: { verification } } = expectIds('near-unversioned', ['maple-live'], [])
  assert.equal(verification.reason, 'conflict_probe_budget_exhausted')
  assert.equal(verification.coverage.conflictProbeComplete, false)
  assert.equal(verification.coverage.budgetExhausted, true)
})
