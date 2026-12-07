import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgentMemory } from '../packages/memex-core/lib/engine.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'memex-t05-'))
  const engines = []
  const open = (opts = {}) => {
    const eng = new AgentMemory({
      root,
      cwd: root,
      workspaceKey: 'ws-t05',
      sessionId: 'sess-t05',
      levels: ['l2', 'l3'],
      ...opts,
    })
    engines.push(eng)
    return eng
  }
  t.after(() => {
    for (const eng of engines) eng.close()
    rmSync(root, { recursive: true, force: true })
  })
  return { root, open }
}

test('T05-1: exposed HOLDOUT-433/473/553 regressions bind CJK compound entity + head checksum attribute without neighbor mismatch', t => {
  const { open } = makeFixture(t)
  const engine = open()
  const devErrors = JSON.parse(readFileSync(join(REPO_ROOT, 'docs/research/v0.67/development-errors.json'), 'utf8'))

  for (const entry of devErrors.exposed_regressions) {
    for (const r of entry.family_records) {
      if (engine.store.get(r.id) !== undefined) continue
      const card = engine.write({
        id: r.id,
        kind: r.kind,
        title: r.title,
        summary: r.summary,
        useWhen: r.summary,
        body: r.body,
        status: r.status || 'active',
        scope: r.scope || 'workspace',
        provenance: {
          evidence: {
            source: r.source,
            version: r.version,
            observedAt: r.observedAt,
            ...(r.validUntil ? { validUntil: r.validUntil } : {}),
          },
        },
      })
      if (r.cold) engine.store.archiveCold(card.id)
    }
  }

  for (const entry of devErrors.exposed_regressions) {
    const res = engine.search({
      query: entry.query.query,
      limit: 5,
      verifyEvidence: true,
    })
    assert.equal(res.verification.status, 'supported', `${entry.query_id} should be supported`)
    assert.equal(res.verification.accepted, true)
    assert.deepEqual(
      res.verification.acceptedIds,
      entry.expected.allowed_support_ids,
      `${entry.query_id} must accept exact gold ${entry.expected.allowed_support_ids}, got ${res.verification.acceptedIds}`,
    )
  }
})

test('T05-2: general attribute-value binding rejects same-entity wrong-attribute, missing-value, negation, unmet condition, and legacy-only quotes', t => {
  const { open } = makeFixture(t)
  const engine = open()

  // 1. Same entity ("苍穹网关"), different attribute (port + snapshot vs requested connection timeout)
  engine.write({
    id: 'cangqiong-port',
    kind: 'fact',
    scope: 'workspace',
    title: '苍穹网关管理端口与备份记录',
    summary: '苍穹网关日常快照与监听配置',
    body: '苍穹网关内部监听端口固定为 8080，每日只读快照归档正常。',
    provenance: { evidence: { source: 'cfg://cangqiong/port', version: 'v1' } },
  })
  const wrongAttr = engine.verifyEvidence({ query: '苍穹网关的连接超时是多少？' })
  assert.equal(wrongAttr.verification.accepted, false)
  assert.equal(wrongAttr.verification.status, 'insufficient')

  // 2. Missing value (mentions entity + listen port, but contains no actual port/value)
  engine.write({
    id: 'vertex-no-val',
    kind: 'fact',
    scope: 'workspace',
    title: 'Vertex Relay listen port inventory entry',
    summary: 'Inventory placeholder for Vertex Relay listen port',
    body: 'Vertex Relay listen port configuration is tracked in the regional catalog without a bound port assignment.',
    provenance: { evidence: { source: 'cfg://vertex/inv', version: 'v1' } },
  })
  const missingVal = engine.verifyEvidence({ query: 'What is the listen port for Vertex Relay?' })
  assert.equal(missingVal.verification.accepted, false)
  assert.equal(missingVal.verification.status, 'insufficient')

  // 3. Negated claim
  engine.write({
    id: 'prism-negated',
    kind: 'fact',
    scope: 'workspace',
    title: 'Prism Collector backup checksum policy',
    summary: 'Stateless backup checksum behavior for Prism Collector',
    body: 'Prism Collector backup checksum is not generated in stateless streaming mode.',
    provenance: { evidence: { source: 'cfg://prism/checksum', version: 'v1' } },
  })
  const negated = engine.verifyEvidence({ query: 'What is the Prism Collector backup checksum?' })
  assert.equal(negated.verification.accepted, false)
  assert.equal(negated.verification.status, 'insufficient')

  // 4. Unmet condition
  engine.write({
    id: 'solaris-unmet',
    kind: 'decision',
    scope: 'workspace',
    title: 'Solaris Ingress failover timeout rule',
    summary: 'Conditional failover timeout for Solaris Ingress',
    body: 'Solaris Ingress failover timeout is 45s only if geo-replication is enabled (currently disabled; prerequisite not met).',
    provenance: { evidence: { source: 'cfg://solaris/timeout', version: 'v1' } },
  })
  const unmet = engine.verifyEvidence({ query: 'What is the Solaris Ingress failover timeout?' })
  assert.equal(unmet.verification.accepted, false)
  assert.equal(unmet.verification.status, 'insufficient')

  // 5. Historical quote without active value
  engine.write({
    id: 'quartz-legacy-quote',
    kind: 'episode',
    scope: 'workspace',
    title: 'Quartz Scheduler retry limit migration note',
    summary: 'Legacy retry limit discussion for Quartz Scheduler',
    body: 'Quartz Scheduler retry limit was previously 3 attempts before deprecation; active limit is not defined here.',
    provenance: { evidence: { source: 'cfg://quartz/note', version: 'v1' } },
  })
  const legacyQuote = engine.verifyEvidence({ query: 'What is the Quartz Scheduler retry limit?' })
  assert.equal(legacyQuote.verification.accepted, false)
  assert.equal(legacyQuote.verification.status, 'insufficient')
})

test('T05-3: out-of-window active conflicts (rank 11), supersedes lineage, invisible scope isolation, and 32+1 conflict probe budget overflow', t => {
  const { open } = makeFixture(t)
  const engine = open()
  const foreignWs = open({ workspaceKey: 'ws-foreign', sessionId: 'sess-foreign' })

  // A. Conflicting active record buried at rank 11 (outside limit=2 and initial 5-hit retrieval window)
  engine.write({
    id: 'rank11-conflict-old-active',
    kind: 'decision',
    scope: 'workspace',
    title: 'Aegis Ledger archive retention ceiling',
    summary: 'Aegis Ledger retention policy',
    body: 'Aegis Ledger archive retention ceiling is 90 days.',
    provenance: { evidence: { source: 'cfg://aegis/retention', version: 'v1' } },
  })
  for (let i = 0; i < 10; i += 1) {
    engine.write({
      id: `aegis-unrelated-${i}`,
      kind: 'episode',
      scope: 'workspace',
      title: `Aegis Ledger routine heartbeat note ${i}`,
      summary: `Aegis Ledger retention check log ${i}`,
      body: `Routine heartbeat ${i} without policy change.`,
      provenance: { evidence: { source: `log://aegis/hb-${i}`, version: 'v1' } },
    })
  }
  engine.write({
    id: 'rank1-conflict-new-active',
    kind: 'decision',
    scope: 'workspace',
    title: 'Aegis Ledger archive retention ceiling',
    summary: 'Aegis Ledger retention ceiling policy',
    body: 'Aegis Ledger archive retention ceiling is 180 days.',
    provenance: { evidence: { source: 'cfg://aegis/retention', version: 'v2' } },
  })

  const outOfWindowConflict = engine.search({
    query: 'Aegis Ledger archive retention ceiling',
    limit: 2,
    verifyEvidence: true,
  })
  assert.equal(outOfWindowConflict.verification.status, 'ambiguous')
  assert.equal(outOfWindowConflict.verification.accepted, false)
  assert.ok(outOfWindowConflict.verification.conflictIds.includes('rank1-conflict-new-active'))
  assert.ok(outOfWindowConflict.verification.conflictIds.includes('rank11-conflict-old-active'))

  // B. Valid supersedes lineage is NOT a conflict, and invisible foreign-workspace conflict does NOT pollute or leak IDs!
  engine.write({
    id: 'sup-v1',
    kind: 'decision',
    scope: 'workspace',
    title: 'Orion Mux max queue limit',
    summary: 'Orion Mux queue limit v1',
    body: 'Orion Mux max queue limit is 512.',
    provenance: { evidence: { source: 'cfg://orion/queue', version: 'v1' } },
  })
  engine.write({
    id: 'sup-v2',
    kind: 'decision',
    scope: 'workspace',
    title: 'Orion Mux max queue limit',
    summary: 'Orion Mux queue limit v2',
    body: 'Orion Mux max queue limit is 1024.',
    links: { supersedes: ['sup-v1'] },
    provenance: { evidence: { source: 'cfg://orion/queue', version: 'v2' } },
  })
  foreignWs.write({
    id: 'foreign-secret-conflict',
    kind: 'decision',
    scope: 'workspace',
    title: 'Orion Mux max queue limit',
    summary: 'Foreign conflicting Orion Mux queue limit',
    body: 'Orion Mux max queue limit is 9999.',
    provenance: { evidence: { source: 'cfg://orion/queue', version: 'v9' } },
  })

  const supersededOk = engine.verifyEvidence({ query: 'Orion Mux max queue limit' })
  assert.equal(supersededOk.verification.status, 'supported')
  assert.equal(supersededOk.verification.accepted, true)
  assert.ok(!JSON.stringify(supersededOk.verification).includes('foreign-secret-conflict'))

  // C. Cross-source same-entity conflicting values (active, non-superseded) -> ambiguous
  engine.write({
    id: 'xs-a',
    kind: 'fact',
    scope: 'workspace',
    title: 'Vega Collector listen port',
    summary: 'Vega Collector listen port 6100',
    body: 'Vega Collector listen port is 6100.',
    provenance: { evidence: { source: 'cfg://vega/east', version: 'v1' } },
  })
  engine.write({
    id: 'xs-b',
    kind: 'fact',
    scope: 'workspace',
    title: 'Vega Collector listen port',
    summary: 'Vega Collector listen port 6200',
    body: 'Vega Collector listen port is 6200.',
    provenance: { evidence: { source: 'cfg://vega/west', version: 'v1' } },
  })
  const crossSourceConflict = engine.verifyEvidence({ query: 'What is the listen port for Vega Collector?' })
  assert.equal(crossSourceConflict.verification.status, 'ambiguous')
  assert.equal(crossSourceConflict.verification.accepted, false)

  // D. 32+1 conflict probe overflow -> ambiguous with conflict_probe_budget_exhausted & coverage.conflictProbeComplete=false & no fabricated conflictIds
  for (let i = 0; i < 34; i += 1) {
    engine.write({
      id: `overflow-${i}`,
      kind: 'fact',
      scope: 'workspace',
      title: `Titan Broker shard-${i} lease timeout`,
      summary: 'Titan Broker lease timeout 30s',
      body: 'Titan Broker lease timeout is 30s.',
      provenance: { evidence: { source: 'cfg://titan/shared-lease', version: 'v1' } },
    })
  }
  const overflowRes = engine.verifyEvidence({ query: 'Titan Broker lease timeout' })
  assert.equal(overflowRes.verification.status, 'ambiguous')
  assert.equal(overflowRes.verification.accepted, false)
  assert.equal(overflowRes.verification.reason, 'conflict_probe_budget_exhausted')
  assert.equal(overflowRes.verification.coverage.complete, false)
  assert.equal(overflowRes.verification.coverage.budgetExhausted, true)
  assert.equal(overflowRes.verification.coverage.conflictProbeComplete, false)
  assert.equal(overflowRes.verification.conflictIds, undefined)
})
