import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { AgentMemory } from '@qiuxu/memex-core/engine'
import { createMcpStdioClient } from './helpers/mcp-client.mjs'

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `memex-${prefix}-`))
}

function createMcpClient({ root, cwd, session }) {
  return createMcpStdioClient({
    args: ['--root', root, '--cwd', cwd, '--session', session, '--levels', 'l2,l3', '--context-tools'],
    clientName: session,
    clientVersion: '1.0',
  })
}

test('W3-1: L2 -> L3 promotion guard blocks sensitive credentials and prevents unverified hypotheses from polluting confirmed L3 contracts/milestones', () => {
  const dir = makeTempDir('w3-promotion-guard')
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(project, { recursive: true })

  const convA = new AgentMemory({ root, cwd: project, sessionId: 'conv-A', levels: ['l2', 'l3'] })
  const convB = new AgentMemory({ root, cwd: project, sessionId: 'conv-B', levels: ['l2', 'l3'] })
  try {
    // 1. Sensitive token cannot enter L3
    assert.throws(
      () => convA.writeProjectShared({
        projectRole: 'interface_contract',
        topicKey: 'api:billing',
        title: 'Billing webhook auth',
        body: 'Authorization: Bearer sk-live-secret1234567890abcdefghijklmnop',
      }),
      (err) => err.code === 'MEMEX_SENSITIVE_L3_REJECTED',
    )

    // 2. Session-private L2 hypothesis cannot be promoted to L3 as interface_contract or verified_milestone
    const l2Hypothesis = convA.write({
      scope: 'session',
      kind: 'open-thread',
      title: 'Draft schema idea',
      body: 'Maybe switch user_id from UUID to int64; not tested yet.',
      provenance: { epistemicStatus: 'hypothesis_or_plan' },
    })

    // Conv-B cannot see Conv-A's L2 scratchpad
    assert.equal(convB.open({ id: l2Hypothesis.id }), undefined)

    assert.throws(
      () => convA.promoteToProject({
        sourceRecordId: l2Hypothesis.id,
        projectRole: 'interface_contract',
        topicKey: 'schema:users',
      }),
      (err) => err.code === 'MEMEX_UNVERIFIED_L3_PROMOTION',
    )

    assert.throws(
      () => convA.promoteToProject({
        sourceRecordId: l2Hypothesis.id,
        projectRole: 'verified_milestone',
      }),
      (err) => err.code === 'MEMEX_UNVERIFIED_L3_PROMOTION',
    )

    // 3. Sharing explicitly as handoff_blocker IS permitted and keeps [HYPOTHESIS/PLAN — UNVERIFIED]
    const handoff = convA.promoteToProject({
      sourceRecordId: l2Hypothesis.id,
      projectRole: 'handoff_blocker',
      topicKey: 'schema:users-migration',
    })
    assert.equal(handoff.record.scope, 'workspace')
    assert.equal(handoff.record.trust, 'untrusted')

    // 4. Promoting an anchored L2 verified receipt as verified_milestone succeeds
    const l2Verified = convA.write({
      scope: 'session',
      kind: 'artifact',
      title: 'Auth token parser pass',
      body: 'packages/auth/parser.js passed 42/42 unit tests.',
      provenance: {
        epistemicStatus: 'verified_receipt',
        receipt: { toolName: 'node:test', exitCode: 0, gitCommit: 'c5795cd' },
      },
    })
    const promotedMilestone = convA.promoteToProject({
      sourceRecordId: l2Verified.id,
      projectRole: 'verified_milestone',
      topicKey: 'module:auth-parser',
      modulePaths: ['packages/auth/parser.js'],
    })
    assert.equal(promotedMilestone.record.scope, 'workspace')
    assert.equal(promotedMilestone.conflictDetected, false)
  } finally {
    convA.close()
    convB.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('W3-2: 3 parallel MCP conversations coordinate via sinceRevision delta feed, sequential supersedes, and concurrent conflict surfacing', async () => {
  const dir = makeTempDir('w3-multi-mcp')
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(project, { recursive: true })

  const clientA = await createMcpClient({ root, cwd: project, session: 'conv-arch-A' })
  const clientB = await createMcpClient({ root, cwd: project, session: 'conv-impl-B' })
  const clientC = await createMcpClient({ root, cwd: project, session: 'conv-test-C' })

  try {
    // Step 1: Conv-A publishes project_goal and interface_contract v1
    const goalPub = await clientA.callTool('memory_sync', {
      mode: 'publish',
      projectRole: 'project_goal',
      topicKey: 'goal:extra-context-v068',
      title: 'Zero third-party dependencies & deterministic SQLite WAL',
      body: 'All packages must run on Node >=24 stdlib without external vector DBs.',
    })
    assert.ok(!goalPub.isError, goalPub.content?.[0]?.text)

    const contractV1 = await clientA.callTool('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: 'contract:pager-api',
      contractVersion: 'v1',
      modulePaths: ['packages/memex-core/lib/context-pager.js'],
      title: 'Pager API v1',
      body: 'materializeStoreContext returns { text, includedIds, activeConflicts }.',
    })
    assert.ok(!contractV1.isError)
    const v1Id = contractV1.structuredContent.record.id
    const v1Rev = contractV1.structuredContent.record.revision

    // Step 2: Conv-B pulls delta from sinceRevision=0 -> receives both records and cursorRevision=v1Rev
    const deltaB1 = await clientB.callTool('memory_sync', { mode: 'delta', sinceRevision: 0 })
    assert.equal(deltaB1.structuredContent.changesCount, 2)
    assert.equal(deltaB1.structuredContent.cursorRevision, v1Rev)
    assert.equal(deltaB1.structuredContent.highWatermarkRevision, v1Rev)
    assert.equal(deltaB1.structuredContent.semantics, 'current_state_convergence')
    assert.equal(deltaB1.structuredContent.hasMore, false)
    assert.equal(deltaB1.structuredContent.truncated, false)
    assert.equal(deltaB1.structuredContent.byRole.project_goal.length, 1)
    assert.equal(deltaB1.structuredContent.byRole.interface_contract.length, 1)

    // Step 3: Conv-B publishes a failed_attempt so Conv-C doesn't repeat the dead end,
    // AND sequentially supersedes contract:pager-api v1 -> v2
    const failedPub = await clientB.callTool('memory_sync', {
      mode: 'publish',
      projectRole: 'failed_attempt',
      topicKey: 'perf:fts5-prefix-scan',
      modulePaths: ['packages/memex-core/lib/store.js'],
      title: 'Unbounded leading-wildcard FTS5 scan timed out',
      body: 'Leading wildcard on 100k cards caused 420ms scan; rejected in favor of indexed source_ref.',
    })
    assert.ok(!failedPub.isError)

    const contractV2 = await clientB.callTool('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: 'contract:pager-api',
      contractVersion: 'v2',
      supersedes: [v1Id],
      expectedTopicRevision: v1Rev,
      title: 'Pager API v2 (adds staleReceipts)',
      body: 'materializeStoreContext returns { text, includedIds, activeConflicts, staleReceipts }.',
    })
    assert.ok(!contractV2.isError)
    assert.equal(contractV2.structuredContent.conflictDetected, false)
    assert.deepEqual(contractV2.structuredContent.supersededIds, [v1Id])
    const v2Id = contractV2.structuredContent.record.id

    // Step 4: Conv-C still holds stale expectedTopicRevision=v1Rev and tries to overwrite contract:pager-api!
    // 4a. With onConflict="reject" -> strictly rejected without corrupting v2!
    const rejectedC = await clientC.callTool('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: 'contract:pager-api',
      contractVersion: 'v2-alt',
      supersedes: [v1Id],
      expectedTopicRevision: v1Rev,
      onConflict: 'reject',
      title: 'Pager API v2-alt (competing)',
      body: 'materializeStoreContext returns { windowMarkdown, citations }.',
    })
    assert.equal(rejectedC.isError, true)
    assert.match(rejectedC.content[0].text, /concurrent L3 update conflict/)

    // 4b. With default onConflict="flag" -> both v2 and v2-alt are preserved and flagged as an active conflict!
    const flaggedC = await clientC.callTool('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: 'contract:pager-api',
      contractVersion: 'v2-alt',
      supersedes: [v1Id],
      expectedTopicRevision: v1Rev,
      onConflict: 'flag',
      title: 'Pager API v2-alt (competing)',
      body: 'materializeStoreContext returns { windowMarkdown, citations }.',
    })
    assert.ok(!flaggedC.isError, flaggedC.content?.[0]?.text)
    assert.equal(flaggedC.structuredContent.conflictDetected, true)
    assert.ok(flaggedC.structuredContent.conflictPeerIds.includes(v2Id))
    const v2AltId = flaggedC.structuredContent.record.id

    // Step 5: Conv-A pulls incremental delta since v1Rev -> receives only post-v1 updates + activeConflicts!
    const deltaA2 = await clientA.callTool('memory_sync', { mode: 'delta', sinceRevision: v1Rev })
    assert.ok(deltaA2.structuredContent.hasChanges)
    assert.equal(deltaA2.structuredContent.byRole.failed_attempt.length, 1)
    const pagerConflict = deltaA2.structuredContent.activeConflicts.find((c) => c.topicKey === 'contract:pager-api')
    assert.ok(pagerConflict, 'incremental delta must surface concurrent contract conflict')
    assert.deepEqual(pagerConflict.recordIds.sort(), [v2Id, v2AltId].sort())

    // And materializing context in Conv-A surfaces both competing contract sides explicitly!
    const matA = await clientA.callTool('memory_materialize', {
      query: 'Pager API materializeStoreContext return contract',
      budgetTokens: 1600,
    })
    assert.ok(matA.structuredContent.activeConflicts.length >= 1)
    assert.ok(matA.content[0].text.includes(v2Id) && matA.content[0].text.includes(v2AltId))
  } finally {
    await Promise.all([clientA.close(), clientB.close(), clientC.close()])
    rmSync(dir, { recursive: true, force: true })
  }
})

test('W3-3 (MR-01): MCP memory_sync(mode="delta") supports composite cursor, afterId, includeLegacyZeroRevision, and rejects filter mismatches', async () => {
  const dir = makeTempDir('w3-mcp-composite-cursor')
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(project, { recursive: true })

  // Seed 3 legacy revision=0 records + 4 modern records
  const seed = new AgentMemory({ root, cwd: project, sessionId: 'conv-seed', levels: ['l2', 'l3'] })
  const legacyIds = []
  const modernIds = []
  try {
    for (let i = 1; i <= 3; i += 1) {
      const pub = seed.writeProjectShared({
        projectRole: 'failed_attempt',
        topicKey: `legacy:item-${i}`,
        title: `Legacy attempt ${i}`,
        body: `Legacy payload ${i}`,
      })
      legacyIds.push(pub.record.id)
    }
    const rawDb = new DatabaseSync(join(root, 'index.db'))
    try {
      for (const id of legacyIds) {
        rawDb.prepare('UPDATE records SET revision = 0 WHERE id = ?').run(id)
      }
    } finally {
      rawDb.close()
    }
    for (let i = 1; i <= 4; i += 1) {
      const pub = seed.writeProjectShared({
        projectRole: 'failed_attempt',
        topicKey: `modern:item-${i}`,
        title: `Modern attempt ${i}`,
        body: `Modern payload ${i}`,
      })
      modernIds.push(pub.record.id)
    }
  } finally {
    seed.close()
  }

  const clientReader = await createMcpClient({ root, cwd: project, session: 'conv-reader' })
  try {
    const tools = await clientReader.listTools()
    const syncSchema = tools.find((t) => t.name === 'memory_sync')?.inputSchema
    assert.ok(syncSchema?.properties?.cursor, 'memory_sync schema must expose cursor')
    assert.ok(syncSchema?.properties?.afterId, 'memory_sync schema must expose afterId')
    assert.ok(syncSchema?.properties?.includeLegacyZeroRevision, 'memory_sync schema must expose includeLegacyZeroRevision')

    // 1. Default delta (includeLegacyZeroRevision omitted) scans only revision > 0 across 2 pages
    const p1 = await clientReader.callToolJson('memory_sync', { mode: 'delta', limit: 2 })
    assert.equal(p1.changesCount, 2)
    assert.equal(p1.hasMore, true)
    assert.ok(p1.cursorRevision < p1.highWatermarkRevision, 'truncated page must not jump cursorRevision to highWatermarkRevision')

    const p2 = await clientReader.callToolJson('memory_sync', { mode: 'delta', cursor: p1.nextCursor, limit: 2 })
    assert.equal(p2.changesCount, 2)
    assert.equal(p2.hasMore, false)
    assert.deepEqual([...p1.changes, ...p2.changes].map((c) => c.id), modernIds)

    // 2. Switching excludeSelf with an existing cursor fails with filterSignature mismatch
    const mismatchRes = await clientReader.callTool('memory_sync', {
      mode: 'delta',
      cursor: p1.nextCursor,
      excludeSelf: true,
      limit: 2,
    })
    assert.equal(mismatchRes.isError, true)
    assert.match(mismatchRes.content[0].text, /filterSignature/)

    // 3. Initial legacy scan (cursor: null, includeLegacyZeroRevision: true) delivers all 3 revision=0 + 4 modern records
    const deliveredAll = []
    let cursor = null
    let first = true
    while (true) {
      const page = await clientReader.callToolJson('memory_sync', {
        mode: 'delta',
        cursor,
        ...(first ? { includeLegacyZeroRevision: true } : {}),
        limit: 2,
      })
      first = false
      deliveredAll.push(...page.changes.map((c) => c.id))
      cursor = page.nextCursor
      if (!page.hasMore) break
    }
    const expectedLegacySorted = [...legacyIds].sort()
    assert.deepEqual(deliveredAll, [...expectedLegacySorted, ...modernIds])

    // 4. afterId tie-breaker parameter also works directly with sinceRevision=0
    const afterFirstLegacy = await clientReader.callToolJson('memory_sync', {
      mode: 'delta',
      sinceRevision: 0,
      afterId: expectedLegacySorted[0],
      limit: 10,
    })
    assert.deepEqual(
      afterFirstLegacy.changes.map((c) => c.id),
      [...expectedLegacySorted.slice(1), ...modernIds],
    )
  } finally {
    await clientReader.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

import './mr-p0-atomicity-and-barrier.mjs'
