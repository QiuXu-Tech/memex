import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgentMemory } from '../packages/memex-core/lib/engine.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MCP_BIN = join(REPO_ROOT, 'packages/memex-mcp/bin/server.mjs')

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'memex-t04-'))
  const instances = []
  const open = (opts = {}) => {
    const eng = new AgentMemory({
      root,
      cwd: root,
      workspaceKey: 'ws-t04',
      sessionId: 'sess-t04',
      levels: ['l2', 'l3'],
      ...opts,
    })
    instances.push(eng)
    return eng
  }
  t.after(() => {
    for (const eng of instances) eng.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, open }
}

test('T04-C01: kind, status, workspace, session, source, and version filters constrain rescue and stale probes before LIMIT', t => {
  const { open } = makeFixture(t)
  const engine = open()
  const otherWs = open({ workspaceKey: 'ws-other', sessionId: 'sess-other' })
  const otherSess = open({ sessionId: 'sess-private-other' })

  // Fact record written first so later high-density generic distractors crowd it out of initial candidateLimit (5*8=40)
  engine.write({
    id: 'zephyr-fact-only',
    kind: 'fact',
    status: 'open',
    scope: 'workspace',
    title: 'Zephyr Bastion operational log',
    summary: 'Extended trace for Zephyr Bastion',
    body: `${'trace line\n'.repeat(40)}Zephyr Bastion failover port is 9443.`,
    provenance: { evidence: { source: 'src://zephyr/log', version: 'v1' } },
  })
  // Near-name distractors share 3/4 card terms ("Zephyr", "failover", "port") so top-5 card rerank excludes zephyr-fact-only, forcing entity rescue ("zephyr" AND "bastion")
  for (let i = 0; i < 8; i += 1) {
    engine.write({
      id: `noise-proc-${i}`,
      kind: 'procedure',
      status: 'active',
      scope: 'workspace',
      title: `Zephyr Edge failover port drain checklist ${i}`,
      summary: `Zephyr Edge failover port procedure step ${i}`,
      body: `Zephyr Edge failover port drain steps ${i}.`,
    })
    engine.write({
      id: `noise-fact-${i}`,
      kind: 'fact',
      status: 'open',
      scope: 'workspace',
      title: `Zephyr Edge failover port baseline metric ${i}`,
      summary: `Zephyr Edge failover port baseline note ${i}`,
      body: `Zephyr Edge failover port baseline note ${i}.`,
    })
  }
  otherWs.write({
    id: 'zephyr-foreign-ws',
    kind: 'procedure',
    status: 'resolved',
    scope: 'workspace',
    title: 'Zephyr Bastion failover port procedure',
    summary: 'Zephyr Bastion failover port 9443',
    body: 'Zephyr Bastion failover port procedure uses 9443.',
    provenance: { evidence: { source: 'src://zephyr/proc', version: 'v1' } },
  })
  otherSess.write({
    id: 'zephyr-foreign-sess',
    kind: 'procedure',
    status: 'resolved',
    scope: 'session',
    title: 'Zephyr Bastion failover port procedure',
    summary: 'Zephyr Bastion failover port 9443',
    body: 'Zephyr Bastion failover port procedure uses 9443.',
    provenance: { evidence: { source: 'src://zephyr/proc', version: 'v1' } },
  })

  // 1. Querying kind='procedure' MUST NOT rescue or accept 'zephyr-fact-only' (kind='fact') or foreign records!
  const wrongKind = engine.search({
    query: 'Zephyr Bastion failover port',
    kind: 'procedure',
    limit: 5,
    verifyEvidence: true,
  })
  assert.equal(wrongKind.verification.accepted, false)
  assert.deepEqual(wrongKind.verification.acceptedIds, [])
  assert.ok(!wrongKind.hits.some((h) => h.id === 'zephyr-fact-only'))
  assert.ok(!wrongKind.verification.rescuedIds.includes('zephyr-fact-only'))

  // 2. Querying kind='fact' + status='resolved' MUST NOT rescue 'zephyr-fact-only' (status='open')!
  const wrongStatus = engine.search({
    query: 'Zephyr Bastion failover port',
    kind: 'fact',
    status: 'resolved',
    limit: 5,
    verifyEvidence: true,
  })
  assert.equal(wrongStatus.verification.accepted, false)
  assert.deepEqual(wrongStatus.verification.acceptedIds, [])

  // 3. Matching kind='fact' + status='open' rescues and supports 'zephyr-fact-only'
  const rightFilters = engine.search({
    query: 'Zephyr Bastion failover port',
    kind: 'fact',
    status: 'open',
    limit: 5,
    verifyEvidence: true,
  })
  assert.equal(rightFilters.verification.accepted, true)
  assert.deepEqual(rightFilters.verification.acceptedIds, ['zephyr-fact-only'])
  assert.deepEqual(rightFilters.verification.rescuedIds, ['zephyr-fact-only'])
})

test('T04-C02-C03-C04: includeExpired never accepts revoked/expired, single conflictUnresolved is ambiguous, and canonical asOf governs SQL + verifier', t => {
  const { open } = makeFixture(t)
  const engine = open()

  engine.write({
    id: 'revoked-waiver',
    kind: 'decision',
    scope: 'workspace',
    title: 'Aurora Gate emergency waiver',
    summary: 'Emergency waiver status for Aurora Gate',
    body: 'Aurora Gate emergency waiver authorization was revoked; do not bypass checks.',
    provenance: {
      evidence: {
        source: 'cfg://aurora/waiver',
        version: 'v2',
        observedAt: '2024-01-01T00:00:00.000Z',
        validUntil: '2024-06-01T00:00:00.000Z',
        revoked: true,
      },
    },
  })

  // C02: includeExpired=true allows displaying historical hit, NEVER accepting a revoked record!
  const histRevoked = engine.search({
    query: 'Aurora Gate emergency waiver',
    includeExpired: true,
    asOf: '2024-03-01T00:00:00.000Z',
    verifyEvidence: true,
  })
  assert.ok(histRevoked.hits.some((h) => h.id === 'revoked-waiver'), 'includeExpired=true keeps historical candidate visible')
  assert.equal(histRevoked.verification.accepted, false)
  assert.equal(histRevoked.verification.status, 'stale')
  assert.equal(histRevoked.verification.reason, 'revoked_evidence')

  // C03: Single record with conflictUnresolved=true MUST return ambiguous / accepted=false
  engine.write({
    id: 'single-conflict',
    kind: 'decision',
    scope: 'workspace',
    title: 'Borealis Switch timeout ceiling',
    summary: 'Timeout ceiling for Borealis Switch',
    body: 'Borealis Switch timeout ceiling is recorded as 60s pending split-brain reconciliation.',
    provenance: {
      conflictUnresolved: true,
      evidence: { source: 'cfg://borealis/timeout', version: 'v1', observedAt: '2024-01-01T00:00:00.000Z' },
    },
  })
  const singleConflict = engine.search({
    query: 'Borealis Switch timeout ceiling',
    verifyEvidence: true,
  })
  assert.equal(singleConflict.verification.status, 'ambiguous')
  assert.equal(singleConflict.verification.accepted, false)
  assert.deepEqual(singleConflict.verification.acceptedIds, [])

  // C04: Canonical asOf across 2024 (valid), exact expiry boundary 2025-01-01T00:00:00.000Z (stale), and 2026 (stale)
  engine.write({
    id: 'windowed-cert',
    kind: 'fact',
    scope: 'workspace',
    title: 'Solstice Vault signing quota',
    summary: 'Solstice Vault active signing quota',
    body: 'Solstice Vault approved signing quota limit is 500 requests/min.',
    provenance: {
      evidence: {
        source: 'cfg://solstice/quota',
        version: 'v1',
        observedAt: '2024-01-01T00:00:00.000Z',
        validUntil: '2025-01-01T00:00:00.000Z',
      },
    },
  })

  const in2024 = engine.search({
    query: 'Solstice Vault signing quota limit',
    asOf: '2024-07-15T12:00:00Z',
    verifyEvidence: true,
  })
  assert.equal(in2024.verification.status, 'supported')
  assert.equal(in2024.verification.accepted, true)
  assert.equal(in2024.verification.evaluatedAt, '2024-07-15T12:00:00.000Z')
  assert.deepEqual(in2024.verification.acceptedIds, ['windowed-cert'])

  const atExactExpiry = engine.search({
    query: 'Solstice Vault signing quota limit',
    asOf: '2025-01-01T00:00:00.000Z',
    verifyEvidence: true,
  })
  assert.equal(atExactExpiry.verification.status, 'stale')
  assert.equal(atExactExpiry.verification.accepted, false)
  assert.equal(atExactExpiry.verification.reason, 'expired_evidence')

  const in2026 = engine.search({
    query: 'Solstice Vault signing quota limit',
    asOf: '2026-06-01T00:00:00.000Z',
    verifyEvidence: true,
  })
  assert.equal(in2026.verification.status, 'stale')
  assert.equal(in2026.verification.accepted, false)

  // Invalid asOf dates must throw TypeError
  for (const badDate of ['not-a-date', '2024-02-31T00:00:00.000Z', '2024-06-01', 12345]) {
    assert.throws(
      () => engine.search({ query: 'Solstice Vault', asOf: badDate, verifyEvidence: true }),
      TypeError,
    )
  }
})

test('T04-C07-C09: limit=1 separates acceptedIds vs returnedAcceptedIds, and production locks C0/C1 unless allowEvalModes is enabled', async t => {
  const { root, open } = makeFixture(t)
  const prodEngine = open()

  // Two active non-conflicting records supporting the same policy (same source+version corroboration)
  prodEngine.write({
    id: 'corrob-1',
    kind: 'fact',
    scope: 'workspace',
    title: 'Helios Router listen port specification',
    summary: 'Helios Router primary port 7070',
    body: 'Helios Router listen port is 7070 in primary config.',
    provenance: { evidence: { source: 'cfg://helios/port', version: 'v1' } },
  })
  prodEngine.write({
    id: 'corrob-2',
    kind: 'fact',
    scope: 'workspace',
    title: 'Helios Router listen port mirror receipt',
    summary: 'Helios Router verified listen port 7070',
    body: 'Helios Router listen port confirmed as 7070 in mirror audit.',
    provenance: { evidence: { source: 'cfg://helios/port', version: 'v1' } },
  })

  // Note: search with higher internal inspection or limit=1 when multiple candidates exist
  const lim1 = prodEngine.search({
    query: 'Helios Router listen port',
    limit: 1,
    verifyEvidence: true,
  })
  assert.equal(lim1.hits.length, 1)
  assert.equal(lim1.verification.status, 'supported')
  assert.equal(lim1.verification.verificationLevel, 'production')
  assert.equal(lim1.verification.coverage.complete, true)
  assert.equal(lim1.verification.coverage.conflictProbeComplete, true)
  assert.equal(lim1.verification.returnedAcceptedIds.length, 1)
  assert.deepEqual(lim1.verification.returnedAcceptedIds, [lim1.hits[0].id])
  assert.ok(lim1.verification.acceptedIds.includes(lim1.hits[0].id))
  assert.ok(Array.isArray(lim1.verification.retrievedCandidateIds))
  assert.ok(Array.isArray(lim1.verification.rescuedIds))

  // Default search without verifyEvidence keeps legacy output (no verification key)
  const legacy = prodEngine.search({ query: 'Helios Router listen port', limit: 2 })
  assert.equal(legacy.verification, undefined)

  // C09: Production engine rejects C0/C1 ablation modes
  for (const mode of ['c0_retrieval_only', 'c1_entity_scope']) {
    assert.throws(
      () => prodEngine.search({ query: 'Helios Router listen port', verifyEvidence: true, verifyMode: mode }),
      /allowEvalModes/i,
    )
  }

  // Eval-enabled engine permits C0/C1 and labels verificationLevel = 'ablation'
  const evalEngine = open({ allowEvalModes: true })
  const ablat = evalEngine.search({
    query: 'Helios Router listen port',
    verifyEvidence: true,
    verifyMode: 'c1_entity_scope',
  })
  assert.equal(ablat.verification.verificationLevel, 'ablation')

  // Also check stdio MCP server rejects c0_retrieval_only without --allow-eval-modes
  const mcpCheck = await new Promise((resolveCheck, rejectCheck) => {
    const child = spawn(process.execPath, [MCP_BIN, '--root', root, '--cwd', root, '--session', 'sess-t04', '--levels', 'l2,l3'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const rl = createInterface({ input: child.stdout })
    const replies = new Map()
    rl.on('line', (line) => {
      const msg = JSON.parse(line)
      if (msg.id !== undefined) replies.set(msg.id, msg)
      if (replies.has(2)) {
        child.stdin.end()
      }
    })
    child.on('error', rejectCheck)
    child.on('exit', () => {
      rl.close()
      resolveCheck(replies.get(2))
    })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't04', version: '1' } } })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`)
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'Helios Router', verifyEvidence: true, verifyMode: 'c0_retrieval_only' } } })}\n`)
  })
  assert.ok(mcpCheck.error || mcpCheck.result?.isError === true, 'Production MCP server must reject ablation verifyMode')
})
