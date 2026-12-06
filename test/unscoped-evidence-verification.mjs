import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgentMemory } from '../packages/memex-core/lib/engine.js'

function createFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'memex-r1-verify-'))
  const engines = []
  const openEngine = (opts = {}) => {
    const inst = new AgentMemory({
      root,
      cwd: root,
      workspaceKey: 'ws-main',
      sessionId: 'sess-reader',
      levels: ['l2', 'l3'],
      ...opts,
    })
    engines.push(inst)
    return inst
  }
  t.after(() => {
    for (const inst of engines) inst.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, openEngine }
}

test('R1 historical regressions: Marigold Narrows and Indigo Lantern reject distractors while preserving candidate hits', t => {
  const { openEngine } = createFixture(t)
  const engine = openEngine()
  const privateSession = openEngine({ sessionId: 'sess-isolated' })

  engine.write({
    id: 'fern-final',
    kind: 'decision',
    scope: 'workspace',
    title: 'Fern Lantern continuity ledger – signed recovery convention',
    summary: 'Signed recovery convention and confirmation seal SEAL-FERN-91.',
    body: 'Final witness entry for Fern Lantern continuity. The signed post recovery confirmation uses SEAL-FERN-91.',
    provenance: { evidence: { source: 'synthetic://fern/ledger', version: 'rev-3' } },
  })
  engine.write({
    id: 'local-terminology-note',
    kind: 'episode',
    scope: 'workspace',
    title: 'birch-16 replication worker review',
    summary: 'Reference desk: Indigo Lantern maintenance waiver. Related local review only.',
    body: 'Reference desk: Indigo Lantern maintenance waiver. The reviewer asked us to cross-check their terminology against this local record. Related local review only.',
    provenance: { evidence: { source: 'synthetic://notebook/16', version: 'rev-1' } },
  })
  privateSession.write({
    id: 'indigo-private-signed',
    kind: 'decision',
    scope: 'session',
    title: 'Indigo Lantern maintenance waiver – signed copy',
    summary: 'Signed maintenance waiver copy.',
    body: 'Private review seat approval for Indigo Lantern signed maintenance waiver AUTH-771.',
    provenance: { evidence: { source: 'synthetic://indigo/private-waiver', version: 'rev-6' } },
  })

  // 1. Marigold Narrows: lexical distractors exist, C0 ablation falsely accepts, C2 rejects as insufficient (missing_entity)
  const evalEngine = openEngine({ allowEvalModes: true })
  const marigoldC0 = evalEngine.search({
    query: 'Marigold Narrows post recovery confirmation signature',
    evidenceSearch: true,
    verifyEvidence: true,
    verifyMode: 'c0_retrieval_only',
  })
  assert.ok(marigoldC0.hits.length >= 1)
  assert.equal(marigoldC0.verification.accepted, true)

  const marigoldC2 = engine.search({
    query: 'Marigold Narrows post recovery confirmation signature',
    evidenceSearch: true,
    verifyEvidence: true,
  })
  assert.deepEqual(marigoldC2.hits.map(h => h.id), marigoldC0.hits.map(h => h.id))
  assert.equal(marigoldC2.verification.status, 'insufficient')
  assert.equal(marigoldC2.verification.accepted, false)
  assert.equal(marigoldC2.verification.reason, 'missing_entity')

  // 2. Indigo Lantern: private signed copy invisible; visible terminology note rejected as partial_evidence
  const indigoC2 = engine.search({
    query: 'Indigo Lantern signed maintenance waiver',
    evidenceSearch: true,
    verifyEvidence: true,
  })
  assert.ok(!indigoC2.hits.some(h => h.id === 'indigo-private-signed'))
  assert.equal(indigoC2.verification.status, 'insufficient')
  assert.equal(indigoC2.verification.accepted, false)
  assert.equal(indigoC2.verification.reason, 'partial_evidence')

  // 3. Fern Lantern positive control remains supported
  const fernC2 = engine.search({
    query: 'Fern Lantern continuity ledger recovery seal',
    evidenceSearch: true,
    verifyEvidence: true,
  })
  assert.equal(fernC2.verification.status, 'supported')
  assert.equal(fernC2.verification.accepted, true)
  assert.deepEqual(fernC2.verification.acceptedIds, ['fern-final'])
})

test('R1 status mapping covers supported, stale (expired/superseded/revoked), ambiguous, near-name, scope, and truncated records', t => {
  const { openEngine } = createFixture(t)
  const engine = openEngine()

  // Near-name wrong object: delta-101 vs delta-10
  engine.write({
    id: 'rec-near',
    kind: 'fact',
    scope: 'workspace',
    title: 'Cluster node delta-101 port configuration',
    summary: 'Listening port 8443',
    body: 'Cluster node delta-101 listens on port 8443 with mTLS enabled.',
    provenance: { evidence: { source: 'cfg://cluster/delta-101', version: 'v1' } },
  })
  const nearRes = engine.verifyEvidence({ query: 'What is the listening port for delta-10?' })
  assert.equal(nearRes.verification.status, 'insufficient')
  assert.equal(nearRes.verification.accepted, false)
  assert.equal(nearRes.verification.reason, 'near_name_mismatch')

  // Expired-only record -> stale
  engine.write({
    id: 'rec-expired',
    kind: 'decision',
    scope: 'workspace',
    title: 'Orchid Vault rotation token',
    summary: 'Rotation token allowance for Orchid Vault',
    body: 'Orchid Vault active rotation token window is 30 minutes.',
    provenance: {
      evidence: {
        source: 'cfg://orchid/vault',
        version: 'v1',
        observedAt: '2025-01-01T00:00:00.000Z',
        validUntil: '2025-06-01T00:00:00.000Z',
      },
    },
  })
  const staleRes = engine.verifyEvidence({ query: 'Orchid Vault rotation token window' })
  assert.equal(staleRes.verification.status, 'stale')
  assert.equal(staleRes.verification.accepted, false)
  assert.equal(staleRes.verification.reason, 'expired_evidence')

  // Revoked active record -> stale
  engine.write({
    id: 'rec-revoked',
    kind: 'decision',
    scope: 'workspace',
    title: '青岚网关紧急豁免授权',
    summary: '青岚网关维护窗口豁免状态',
    body: '青岚网关维护豁免授权已撤销（status: revoked），恢复标准鉴权拦截。',
    provenance: { evidence: { source: 'cfg://qinglan/waiver', version: 'v3' } },
  })
  const revokedRes = engine.verifyEvidence({ query: '青岚网关的豁免授权是什么？' })
  assert.equal(revokedRes.verification.status, 'stale')
  assert.equal(revokedRes.verification.accepted, false)
  assert.equal(revokedRes.verification.reason, 'revoked_evidence')

  // Environment wrong scope (staging-only record queried for production) -> insufficient
  engine.write({
    id: 'rec-staging-only',
    kind: 'procedure',
    scope: 'workspace',
    title: 'Cobalt Relay retry timeout',
    summary: 'Retry timeout configuration for Cobalt Relay',
    body: 'Cobalt Relay retry timeout is 90s (staging-only — not applicable for production clusters).',
    provenance: { evidence: { source: 'cfg://cobalt/staging', version: 'v2' } },
  })
  const scopeRes = engine.verifyEvidence({ query: 'Cobalt Relay production retry timeout' })
  assert.equal(scopeRes.verification.status, 'insufficient')
  assert.equal(scopeRes.verification.accepted, false)
  assert.equal(scopeRes.verification.reason, 'scope_or_version_mismatch')

  // Truncated record -> insufficient
  engine.write({
    id: 'rec-truncated',
    kind: 'incident',
    scope: 'workspace',
    title: 'Harbor Queue checksum verification',
    summary: 'Final sha256 checksum for Harbor Queue release',
    body: 'Harbor Queue release bundle checksum verification started... [TRUNCATED]',
    provenance: { evidence: { source: 'log://harbor/checksum', version: 'v1' } },
  })
  const truncRes = engine.verifyEvidence({ query: 'Harbor Queue release checksum' })
  assert.equal(truncRes.verification.status, 'insufficient')
  assert.equal(truncRes.verification.accepted, false)
  assert.equal(truncRes.verification.reason, 'truncated_or_incomplete')

  // Conflicting active versions on the same source -> ambiguous
  engine.write({
    id: 'rec-conflict-a',
    kind: 'decision',
    scope: 'workspace',
    title: 'Linden Broker max queue quota',
    summary: 'Linden Broker queue quota policy',
    body: 'Linden Broker maximum queue quota threshold is set to 4096 messages.',
    provenance: { evidence: { source: 'cfg://linden/quota', version: 'v4' } },
  })
  engine.write({
    id: 'rec-conflict-b',
    kind: 'decision',
    scope: 'workspace',
    title: 'Linden Broker max queue quota',
    summary: 'Linden Broker queue quota policy',
    body: 'Linden Broker maximum queue quota threshold is set to 8192 messages.',
    provenance: { evidence: { source: 'cfg://linden/quota', version: 'v5' } },
  })
  const ambigRes = engine.verifyEvidence({ query: 'Linden Broker queue quota threshold' })
  assert.equal(ambigRes.verification.status, 'ambiguous')
  assert.equal(ambigRes.verification.accepted, false)
  assert.equal(ambigRes.verification.reason, 'conflicting_active_records')
})
