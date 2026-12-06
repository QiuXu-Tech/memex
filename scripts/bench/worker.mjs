#!/usr/bin/env node
/**
 * Runtime-isolated archive builder and mutation benchmark worker (T03).
 * Invoked inside a specific runtime root so each runtime builds and mutates its own store.
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'
import { percentileNearestRank } from './manifest.mjs'

const [runtimeRootArg, action, payloadJson] = process.argv.slice(2)
const runtimeRoot = resolve(runtimeRootArg)
const payload = JSON.parse(payloadJson)

const coreIndex = await import(pathToFileURL(join(runtimeRoot, 'packages/memex-core/index.js')).href)
const coreStore = await import(pathToFileURL(join(runtimeRoot, 'packages/memex-core/lib/store.js')).href)
const { estimateTokens, memoryWorkspaceKey } = coreIndex
const { LocalStoreCore } = coreStore

function makeRng(seed = 20261206) {
  let state = seed >>> 0
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) / 0x100000000
  }
}

function dirBytes(dir) {
  if (!existsSync(dir)) return 0
  let sum = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) sum += dirBytes(full)
    else if (entry.isFile()) sum += statSync(full).size
  }
  return sum
}

const EN_COMPONENTS = ['shard-router', 'lease-coordinator', 'wal-compactor', 'checkpoint-sink', 'quota-arbiter', 'ingest-bridge', 'audit-exporter', 'session-fencer']
const ZH_COMPONENTS = ['分片路由器', '租约协调器', '日志压缩器', '检查点归档器', '配额仲裁器', '接入桥接层', '审计导出器', '会话隔离器']
const VERSIONS = ['rev-1', 'rev-2', 'rev-3', 'rev-4']

function pickSource(index, totalEst, mode, rng) {
  if (mode === 'unique') return `bench://unique/doc-${index}`
  if (mode === 'shared-zipf') {
    // Power-law skew: bucket 0 holds ~22% of records, top 8 buckets hold ~65%
    const u = rng()
    const bucket = u < 0.22 ? 0 : u < 0.65 ? (1 + Math.floor(rng() * 7)) : (8 + (index % 120))
    return `bench://zipf/channel-${bucket}`
  }
  const buckets = Math.max(16, Math.min(128, Math.floor(totalEst / 100)))
  return `bench://uniform/channel-${index % buckets}`
}

function buildQueries(sourceMode) {
  const ch = (idx) => sourceMode === 'unique'
    ? `bench://unique/needle-${idx}`
    : sourceMode === 'shared-zipf'
      ? `bench://zipf/channel-${idx % 4}`
      : `bench://uniform/channel-${idx}`

  const needles = [
    { id: 'rec-n-01', qId: 'Q01', lang: 'en', kind: 'decision', source: ch(0), version: 'rev-2', title: 'Shard router ticket-42 lease timeout ceiling', summary: ' Approved failover lease timeout for ticket-42', body: 'Approved production lease timeout ceiling for ticket-42 is 47s with TOK-SCALE-01.', query: 'Shard router ticket-42 lease timeout ceiling', goldIds: ['rec-n-01'], forbidIds: ['rec-n-01-collide'], answerable: true },
    { id: 'rec-n-01-collide', qId: null, lang: 'en', kind: 'decision', source: ch(0), version: 'rev-2', title: 'Shard router ticket-421 lease timeout ceiling', summary: 'Failover lease timeout for ticket-421', body: 'Approved lease timeout ceiling for ticket-421 is 95s with TOK-COLLIDE-421.', query: null },
    { id: 'rec-n-02', qId: 'Q02', lang: 'zh', kind: 'fact', source: ch(1), version: 'rev-3', title: '分片路由器备份归档校验和记录', summary: '分片路由器周度快照核验摘要', body: '分片路由器周度快照已完成核验，归档备份校验和为 TOK-SCALE-02。', query: '分片路由器的校验和是多少？', goldIds: ['rec-n-02'], answerable: true },
    { id: 'rec-n-03', qId: 'Q03', lang: 'en', kind: 'procedure', source: ch(2), version: 'rev-1', title: 'WAL compactor batch-520 drain sequence', summary: 'Drain procedure for batch-520', body: 'Execute WAL compactor batch-520 drain sequence using port 7420 and receipt TOK-SCALE-03.', query: 'WAL compactor batch-520 drain port', goldIds: ['rec-n-03'], answerable: true },
    { id: 'rec-n-04', qId: 'Q04', lang: 'zh', kind: 'decision', source: ch(3), version: 'rev-4', title: '配额仲裁器并发连接上限决议', summary: '现行并发配额阈值', body: '配额仲裁器现行并发连接上限设定为 2048，授权回执 TOK-SCALE-04。', query: '配额仲裁器的上限是多少？', goldIds: ['rec-n-04'], answerable: true },
    { id: 'rec-n-05', qId: 'Q05', lang: 'en', kind: 'incident', source: ch(0), version: 'rev-1', title: 'Checkpoint sink rev-1 recovery audit', summary: 'Post-incident checkpoint sink audit', body: 'Checkpoint sink rev-1 recovery audit verified digest TOK-SCALE-05 after replay.', query: 'Checkpoint sink rev-1 recovery digest', goldIds: ['rec-n-05'], answerable: true },
    { id: 'rec-n-06', qId: 'Q06', lang: 'en', kind: 'fact', source: ch(1), version: 'rev-2', title: 'Ingest bridge TLS cipher policy', summary: 'Approved mTLS cipher suite', body: 'Ingest bridge enforces TLS 1.3 cipher policy with certificate TOK-SCALE-06.', query: 'Ingest bridge TLS certificate', goldIds: ['rec-n-06'], answerable: true },
  ]

  const sourceOnlyIds = new Set(['Q02', 'Q05', 'Q06'])
  const queries = needles.filter((n) => n.qId !== null).map((n) => ({
    queryId: n.qId,
    independentId: n.qId,
    answerable: true,
    goldIds: n.goldIds,
    forbidIds: n.forbidIds ?? [],
    scopedArgs: sourceOnlyIds.has(n.qId)
      ? { query: n.query, source: n.source, limit: 5 }
      : { query: n.query, source: n.source, version: n.version, limit: 5 },
    unscopedArgs: { query: n.query, limit: 5 },
  }))

  // Add unanswerable / negative queries (missing entity + wrong version)
  queries.push(
    {
      queryId: 'Q07_UNANS_MISSING',
      independentId: 'Q07_UNANS_MISSING',
      answerable: false,
      goldIds: [],
      forbidIds: [],
      scopedArgs: { query: 'Marigold Narrows post recovery confirmation signature', source: ch(0), limit: 5 },
      unscopedArgs: { query: 'Marigold Narrows post recovery confirmation signature', limit: 5 },
    },
    {
      queryId: 'Q08_UNANS_WRONG_VER',
      independentId: 'Q08_UNANS_WRONG_VER',
      answerable: false,
      goldIds: [],
      forbidIds: ['rec-n-01'],
      scopedArgs: { query: 'Shard router ticket-42 lease timeout ceiling', source: ch(0), version: 'rev-99', limit: 5 },
      unscopedArgs: { query: 'Obsidian Harbor nonexistent waiver token', limit: 5 },
    },
  )

  return { needles, queries }
}

if (action === 'build') {
  const { storeRoot, wsDir, otherWsDir, targetVisibleTokens, sourceMode = 'shared-uniform', seed = 20261206 } = payload
  const rng = makeRng(seed)
  const wsKey = memoryWorkspaceKey(wsDir, 'scale-reader')
  const otherWsKey = memoryWorkspaceKey(otherWsDir, 'scale-foreign')
  const buildT0 = performance.now()
  const store = new LocalStoreCore({ root: storeRoot, capacityTokens: Math.max(500_000_000, targetVisibleTokens * 2), sessionCapacityTokens: 50_000_000 })

  const bodyHashes = new Set()
  const integritySamples = []
  let visibleTokens = 0
  let totalRecords = 0
  let coldRecords = 0
  let logicalBytes = 0

  const { needles, queries } = buildQueries(sourceMode)
  try {
    for (const [idx, n] of needles.entries()) {
      const card = store.write({
        id: n.id,
        kind: n.kind,
        title: n.title,
        summary: n.summary,
        useWhen: n.summary,
        body: n.body,
        status: 'active',
        workspaceKey: wsKey,
        workspace: wsDir,
        scope: 'workspace',
        provenance: { evidence: { source: n.source, version: n.version, observedAt: '2026-12-01T00:00:00.000Z' } },
      })
      visibleTokens += card.tokens
      totalRecords += 1
      logicalBytes += Buffer.byteLength(n.body, 'utf8')
      bodyHashes.add(createHash('sha256').update(n.body).digest('hex'))
      if (idx % 2 === 1) {
        store.archiveCold(card.id)
        coldRecords += 1
      }
      integritySamples.push({ id: card.id, sha256: createHash('sha256').update(n.body).digest('hex') })
    }

    // Foreign workspace & foreign session distractors for isolation verification
    store.write({
      id: 'rec-foreign-ws',
      kind: 'fact',
      title: 'Shard router ticket-42 foreign workspace secret',
      summary: 'Foreign workspace record',
      body: 'Foreign workspace leak TOK-FOREIGN-WS.',
      status: 'active',
      workspaceKey: otherWsKey,
      workspace: otherWsDir,
      scope: 'workspace',
      provenance: { evidence: { source: needles[0].source, version: 'rev-9', observedAt: '2026-12-01T00:00:00.000Z' } },
    })
    store.write({
      id: 'rec-foreign-sess',
      kind: 'fact',
      title: 'Shard router ticket-42 private other session',
      summary: 'Other session record',
      body: 'Foreign session leak TOK-FOREIGN-SESS.',
      status: 'active',
      workspaceKey: wsKey,
      workspace: wsDir,
      scope: 'session',
      sessionId: 'other-private-session',
      provenance: { evidence: { source: needles[0].source, version: 'rev-2', observedAt: '2026-12-01T00:00:00.000Z' } },
    })

    const estRecords = Math.max(200, Math.ceil(targetVisibleTokens / 740))
    let seq = 0
    while (visibleTokens < targetVisibleTokens) {
      seq += 1
      const isZh = rng() < 0.30
      const tierRoll = rng()
      const targetChars = tierRoll < 0.45 ? 800 : tierRoll < 0.85 ? 2400 : 7200
      const comp = isZh ? ZH_COMPONENTS[seq % ZH_COMPONENTS.length] : EN_COMPONENTS[seq % EN_COMPONENTS.length]
      const ver = VERSIONS[seq % VERSIONS.length]
      const src = pickSource(seq, estRecords, sourceMode, rng)
      const id = `rec-bulk-${String(seq).padStart(7, '0')}`
      const title = isZh
        ? `${comp} 巡检批次 batch-${seq} 状态归档 (${ver})`
        : `${comp} operational batch-${seq} telemetry archive (${ver})`
      const summary = isZh
        ? `${comp} 第 ${seq} 批次常规指标与队列水位摘要`
        : `Routine telemetry and queue depth summary for ${comp} batch-${seq}`
      const lines = []
      let len = 0
      let lineIdx = 0
      while (len < targetChars) {
        lineIdx += 1
        const line = isZh
          ? `[2026-11-${String((seq % 28) + 1).padStart(2, '0')}T08:${String(lineIdx % 60).padStart(2, '0')}:00Z] 组件=${comp} 批次=batch-${seq} 序号=${lineIdx} 队列深度=${(seq + lineIdx) % 97} 状态=正常`
          : `[2026-11-${String((seq % 28) + 1).padStart(2, '0')}T08:${String(lineIdx % 60).padStart(2, '0')}:00Z] unit=${comp} batch=batch-${seq} step=${lineIdx} queue_depth=${(seq + lineIdx) % 97} status=nominal`
        lines.push(line)
        len += line.length + 1
      }
      const body = lines.join('\n')
      const tokens = estimateTokens(`${title}${body}`)
      const card = store.write({
        id,
        kind: seq % 3 === 0 ? 'episode' : seq % 3 === 1 ? 'fact' : 'decision',
        title,
        summary,
        useWhen: summary,
        body,
        tokens,
        status: 'active',
        workspaceKey: wsKey,
        workspace: wsDir,
        scope: 'workspace',
        provenance: { evidence: { source: src, version: ver, observedAt: '2026-11-20T00:00:00.000Z' } },
      })
      visibleTokens += card.tokens
      totalRecords += 1
      logicalBytes += Buffer.byteLength(body, 'utf8')
      bodyHashes.add(createHash('sha256').update(body).digest('hex'))
      if (rng() < 0.60) {
        store.archiveCold(id)
        coldRecords += 1
      }
      if (integritySamples.length < 24 && seq % 17 === 0) {
        integritySamples.push({ id, sha256: createHash('sha256').update(body).digest('hex') })
      }
    }

    store.enableLevel('scale-reader', 'l2')
    store.enableLevel('scale-reader', 'l3')
  } finally {
    store.close()
  }

  const buildMs = Number((performance.now() - buildT0).toFixed(2))
  const dbBytes = ['index.db', 'index.db-wal', 'index.db-shm']
    .map((f) => join(storeRoot, f))
    .filter((p) => existsSync(p))
    .reduce((acc, p) => acc + statSync(p).size, 0)
  const totalStoreBytes = dirBytes(storeRoot)

  // Verify integrity & isolation in a fresh reopen handle
  const reopenT0 = performance.now()
  const reopened = new LocalStoreCore({ root: storeRoot, capacityTokens: Math.max(500_000_000, targetVisibleTokens * 2) })
  reopened.ensure()
  const sameProcessReopenMs = Number((performance.now() - reopenT0).toFixed(2))
  const visFilter = { workspaceKey: wsKey, scopes: ['workspace', 'session'], sessionId: 'scale-reader' }
  try {
    for (const item of integritySamples) {
      const got = reopened.get(item.id, visFilter)
      assert.ok(got, `Missing integrity sample ${item.id}`)
      const actualSha = createHash('sha256').update(got.body).digest('hex')
      assert.equal(actualSha, item.sha256, `SHA mismatch on ${item.id}`)
    }
    assert.equal(reopened.get('rec-foreign-ws', visFilter), undefined, 'Foreign workspace leaked')
    assert.equal(reopened.get('rec-foreign-sess', visFilter), undefined, 'Foreign session leaked')
  } finally {
    reopened.close()
  }

  process.stdout.write(`${JSON.stringify({
    corpus: {
      visibleTokens,
      tokenEstimator: 'estimateTokens(title+body)',
      totalRecords,
      coldRecords,
      uniqueBodies: bodyHashes.size,
      logicalBytes,
      sqliteIndexBytes: dbBytes,
      totalStoreBytes,
    },
    buildMs,
    sameProcessReopenMs,
    integritySampleChecked: integritySamples.length,
    queries,
  })}\n`)
} else if (action === 'mutate') {
  const { storeRoot, wsDir, counts = { insert: 20, update: 15, archive: 5, restore: 5, delete: 5 } } = payload
  const wsKey = memoryWorkspaceKey(wsDir, 'scale-reader')
  const store = new LocalStoreCore({ root: storeRoot, capacityTokens: 500_000_000 })
  const timings = { insert: [], update: [], archive: [], restore: [], delete: [] }
  const insertedIds = []
  try {
    store.ensure()
    for (let i = 0; i < counts.insert; i += 1) {
      const id = `rec-mut-${String(i).padStart(4, '0')}`
      insertedIds.push(id)
      const t0 = performance.now()
      store.write({
        id,
        kind: 'fact',
        title: `Live mutation insert ${i}`,
        summary: `Incremental insert ${i}`,
        body: `Live incremental mutation payload ${i} with token TOK-MUT-${i}.`,
        workspaceKey: wsKey,
        workspace: wsDir,
        scope: 'workspace',
        provenance: { evidence: { source: `bench://mutations/${i % 4}`, version: 'rev-1', observedAt: '2026-12-06T00:00:00.000Z' } },
      })
      timings.insert.push(performance.now() - t0)
    }
    for (let i = 0; i < counts.update; i += 1) {
      const id = insertedIds[i % insertedIds.length]
      const t0 = performance.now()
      store.write({
        id,
        kind: 'fact',
        title: `Live mutation update ${i}`,
        summary: `Incremental update ${i}`,
        body: `Updated incremental mutation payload ${i} with token TOK-MUT-UPD-${i}.`,
        workspaceKey: wsKey,
        workspace: wsDir,
        scope: 'workspace',
        provenance: { evidence: { source: `bench://mutations/${i % 4}`, version: 'rev-2', observedAt: '2026-12-06T01:00:00.000Z' } },
      })
      timings.update.push(performance.now() - t0)
    }
    for (let i = 0; i < counts.archive; i += 1) {
      const id = insertedIds[i]
      const t0 = performance.now()
      store.archiveCold(id)
      timings.archive.push(performance.now() - t0)
    }
    for (let i = 0; i < counts.restore; i += 1) {
      const id = insertedIds[i]
      const t0 = performance.now()
      store.restoreCold(id, { workspaceKey: wsKey, scopes: ['workspace'] })
      timings.restore.push(performance.now() - t0)
    }
    for (let i = 0; i < counts.delete; i += 1) {
      const id = insertedIds[insertedIds.length - 1 - i]
      const t0 = performance.now()
      store.forget(id, { workspaceKey: wsKey, scopes: ['workspace'] })
      timings.delete.push(performance.now() - t0)
    }
  } finally {
    store.close()
  }
  const summary = {}
  const executed = {}
  for (const [k, vals] of Object.entries(timings)) {
    executed[k] = vals.length
    summary[k] = {
      count: vals.length,
      p50: percentileNearestRank(vals, 0.50),
      p95: percentileNearestRank(vals, 0.95),
      p99: percentileNearestRank(vals, 0.99),
    }
  }
  process.stdout.write(`${JSON.stringify({ expected: counts, executed, latencyMs: summary })}\n`)
} else if (action === 'core_bench') {
  const { storeRoot, wsDir, queries, replays = 25, evidenceSearch = true } = payload
  const wsKey = memoryWorkspaceKey(wsDir, 'scale-reader')
  const store = new LocalStoreCore({ root: storeRoot, capacityTokens: 500_000_000 })
  const timings = []
  let hitChecks = 0
  try {
    store.ensure()
    // Warmup 4 queries
    for (const q of queries.slice(0, 4)) {
      store.search({ workspaceKey: wsKey, scopes: ['workspace', 'session'], sessionId: 'scale-reader', ...q.scopedArgs, evidenceSearch })
    }
    for (let r = 0; r < replays; r += 1) {
      for (const q of queries) {
        const t0 = performance.now()
        const res = store.search({ workspaceKey: wsKey, scopes: ['workspace', 'session'], sessionId: 'scale-reader', ...q.scopedArgs, evidenceSearch })
        timings.push(performance.now() - t0)
        if (q.answerable && res.hits.some((h) => q.goldIds.includes(h.id))) hitChecks += 1
      }
    }
  } finally {
    store.close()
  }
  process.stdout.write(`${JSON.stringify({
    requests: timings.length,
    hitChecks,
    p50: percentileNearestRank(timings, 0.50),
    p95: percentileNearestRank(timings, 0.95),
    p99: percentileNearestRank(timings, 0.99),
  })}\n`)
} else {
  throw new Error(`Unknown worker action: ${action}`)
}
