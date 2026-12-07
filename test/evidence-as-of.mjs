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
const cutoff = '2020-06-15T12:00:00.000Z'
const beforeCutoff = '2020-06-14T12:00:00.000Z'
const afterCutoff = '2020-06-16T12:00:00.000Z'
const source = key => `synthetic://w50/ledger/${key}`
const phrase = key => `signed ledger ${key}`
const requests = [['schema', 'tools/list', {}]]
const search = (label, key, options = {}) => {
  requests.push([label, 'tools/call', { name: 'memory_search', arguments: {
    query: `"${phrase(key)}"`, source: source(key), verifyEvidence: true, asOf: cutoff, ...options,
  } }])
}
search('limit', 'cedar', { limit: 1, asOf: '2020-06-15T14:00:00+02:00' })
search('past', 'rowan')
search('equal-observation', 'maple')
search('equal-expiry', 'birch')
search('undated', 'oak')
search('malformed-observation', 'yew')
search('workspace', 'elm')
search('session', 'ash')
search('superseded', 'alder', { status: 'superseded', includeExpired: true })
search('no-zone', 'maple', { asOf: '2020-06-15T12:00:00' })
search('bad-date', 'maple', { asOf: '2020-02-30T12:00:00Z' })
search('include-expired', 'birch', { includeExpired: true })
search('default', 'cedar', { limit: 1, asOf: undefined })
search('default-expiry', 'rowan', { asOf: undefined })
search('cutoff-display', 'rowan', { openTop: true })
search('mismatched-receipt-time', 'tamarack')
search('empty-original', 'cypress')

let responses
before(() => {
  const fixture = mkdtempSync(join(tmpdir(), 'memex-as-of-'))
  const root = join(fixture, 'store')
  const cwd = join(fixture, 'workspace')
  const otherCwd = join(fixture, 'other-workspace')
  const levels = ['l2', 'l3']
  const engines = []
  try {
    mkdirSync(cwd)
    mkdirSync(otherCwd)
    const open = (dir, sessionId) => {
      const engine = new AgentMemory({ root, cwd: dir, sessionId, levels })
      engines.push(engine)
      return engine
    }
    const visible = open(cwd, 'study')
    const otherWorkspace = open(otherCwd, 'study')
    const otherSession = open(cwd, 'other')
    const write = (key, id, observedAt, { engine = visible, scope = 'workspace', status = 'active', version = 'v1', validUntil, body = `Original record: ${phrase(key)}.` } = {}) => {
      engine.write({ id, scope, status, kind: 'decision', title: phrase(key), summary: phrase(key),
        body,
        provenance: { evidence: { source: source(key), version, ...(observedAt && { observedAt }), ...(validUntil && { validUntil }) } },
      })
    }
    write('cedar', 'cedar-old', beforeCutoff)
    write('cedar', 'cedar-new', afterCutoff, { version: 'v2' })
    write('rowan', 'rowan', beforeCutoff, { validUntil: afterCutoff })
    write('maple', 'maple', cutoff)
    write('birch', 'birch', beforeCutoff, { validUntil: cutoff })
    write('oak', 'oak')
    write('yew', 'yew')
    write('elm', 'elm', beforeCutoff, { engine: otherWorkspace })
    write('ash', 'ash', beforeCutoff, { engine: otherSession, scope: 'session' })
    write('alder', 'alder', beforeCutoff, { status: 'superseded' })
    write('tamarack', 'tamarack', beforeCutoff, {
      body: JSON.stringify({ observedAt: afterCutoff, excerpt: `Original record: ${phrase('tamarack')}.` }),
    })
    write('cypress', 'cypress', beforeCutoff, { body: '' })
    const db = visible.store.database()
    // The normal write API rejects malformed dates. Simulate a legacy row.
    db.prepare("UPDATE records SET provenance_json = json_set(provenance_json, '$.evidence.observedAt', ?) WHERE id = ?").run('not-a-date', 'yew')
    // Identical content and a deterministic recency difference make the later
    // observation the default limit=1 winner. Verify that in the control.
    const now = Date.now()
    db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(now - 30 * 86_400_000, 'cedar-old')
    db.prepare('UPDATE records SET updated_at = ? WHERE id = ?').run(now, 'cedar-new')
    engines.forEach(engine => engine.close())

    const messages = [
      { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'as-of-test', version: '1' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      ...requests.map(([, method, params], index) => ({ jsonrpc: '2.0', id: index + 1, method, params })),
    ]
    const exchange = spawnSync(process.execPath, ['--import', register, server, '--cwd', cwd, '--root', root, '--session', 'study', '--levels', levels.join(',')], {
      encoding: 'utf8', timeout: 15_000, input: messages.map(message => JSON.stringify(message) + '\n').join(''),
    })
    assert.ifError(exchange.error)
    assert.equal(exchange.status, 0, exchange.stderr)
    const lines = exchange.stdout.trim().split('\n').map(line => JSON.parse(line))
    const byId = new Map(lines.map(response => [response.id, response]))
    assert.equal(lines.length, requests.length + 1, exchange.stdout)
    assert.ok(byId.get(0)?.result?.protocolVersion, exchange.stdout)
    responses = Object.fromEntries(requests.map(([label], index) => {
      const response = byId.get(index + 1)
      assert.ok(response?.result || response?.error, `missing reply for ${label}`)
      return [label, response]
    }))
  } finally {
    engines.forEach(engine => engine.close())
    rmSync(fixture, { recursive: true, force: true })
  }
})

function result(label) {
  const { result, error } = responses[label]
  assert.equal(error, undefined, JSON.stringify(error))
  assert.notEqual(result.isError, true, JSON.stringify(result))
  return result.structuredContent
}

function acceptance(label, ids) {
  const content = result(label)
  assert.ok(content?.verification, `missing verification for ${label}`)
  assert.deepEqual(content.verification.acceptedIds, ids, label)
  assert.equal(content.verification.accepted, ids.length > 0, label)
  return content
}

test('MCP tools/list exposes a string asOf with a cutoff or timezone description', () => {
  const tool = responses.schema.result.tools.find(tool => tool.name === 'memory_search')
  assert.equal(tool?.inputSchema.properties.asOf?.type, 'string')
  assert.match(tool.inputSchema.properties.asOf.description ?? '', /cutoff|time zone|timezone|UTC|offset|ISO 8601/i)
})
test('later observation cannot win limit=1 and the receipt exposes the normalized cutoff and original observation', () => {
  const content = acceptance('limit', ['cedar-old'])
  assert.equal(content.verification.asOf, cutoff)
  assert.equal(content.hits.find(hit => hit.id === 'cedar-old')?.evidence?.observedAt, beforeCutoff)
})
test('currently expired evidence was eligible before its expiry', () => acceptance('past', ['rowan']))
test('an observation at the cutoff is eligible', () => acceptance('equal-observation', ['maple']))
test('expiry at the cutoff is ineligible', () => acceptance('equal-expiry', []))
test('missing observation date cannot establish eligibility', () => acceptance('undated', []))
test('malformed legacy observation date cannot establish eligibility', () => acceptance('malformed-observation', []))
test('same-name records outside the workspace or session stay invisible', () => {
  for (const label of ['workspace', 'session']) assert.deepEqual(acceptance(label, []).hits, [])
})
test('superseded record without a transition time cannot establish historical eligibility', () => acceptance('superseded', []))
test('zone-free or impossible cutoffs return explicit protocol or tool errors', () => {
  for (const label of ['no-zone', 'bad-date']) {
    const response = responses[label]
    assert.ok(response.error || response.result.isError === true, `${label} accepted: ${JSON.stringify(response)}`)
  }
})
test('includeExpired keeps expired candidates inspectable without accepting them at the cutoff', () => {
  const content = acceptance('include-expired', [])
  assert.ok(content.hits.some(hit => hit.id === 'birch'))
})
test('without asOf the ordinary newer winner and current-expiry behavior are preserved', () => {
  acceptance('default', ['cedar-new'])
  acceptance('default-expiry', [])
})
test('the card and opening preview both use the requested cutoff for displayed validity', () => {
  acceptance('cutoff-display', ['rowan'])
  const text = responses['cutoff-display'].result.content[0].text
  assert.equal(text.match(/validity=not expired/g)?.length, 2)
  assert.doesNotMatch(text, /validity=expired/)
})
test('disagreement between stored and original observation times cannot support the claim', () => {
  acceptance('mismatched-receipt-time', [])
})
test('an empty original cannot be supported by the searchable card header', () => {
  acceptance('empty-original', [])
})
