#!/usr/bin/env node
/**
 * R5 post-v0.66.0 archive scale & concurrency benchmark harness (`archive-scale-v1`).
 *
 * Exercises mixed short/medium/long bilingual records, identifier prefix collisions,
 * cross-workspace/session distractors, restart readback integrity, incremental writes,
 * and worker-thread read concurrency (1 / 4 / 16) while recording commit, visible tokens,
 * p50/p95/p99, throughput, peak RSS, SQLite index bytes, and startup latency.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, totalmem, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { parseArgs } from 'node:util'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { estimateTokens, memoryWorkspaceKey } from '../packages/memex-core/index.js'
import { AgentMemory } from '../packages/memex-core/lib/engine.js'
import { LocalStoreCore } from '../packages/memex-core/lib/store.js'

if (!isMainThread) {
  const { root, cwd, sessionId, queries, useScopes, evidenceSearch, verifyEvidence } = workerData
  const engine = new AgentMemory({ root, cwd, sessionId, levels: ['l2', 'l3'] })
  const timings = []
  let okCount = 0
  try {
    for (const q of queries) {
      const t0 = performance.now()
      const res = engine.search({
        query: q.query,
        limit: 5,
        ...(useScopes && q.source ? { source: q.source } : {}),
        ...(useScopes && q.version ? { version: q.version } : {}),
        evidenceSearch,
        verifyEvidence,
      })
      timings.push(performance.now() - t0)
      const hitIds = res.hits.map((h) => h.id)
      const accepted = verifyEvidence ? res.verification.accepted : hitIds.length > 0
      const hitOk = q.expectedId
        ? hitIds.includes(q.expectedId) && (!verifyEvidence || accepted)
        : (verifyEvidence ? !accepted : hitIds.length === 0)
      if (hitOk) okCount += 1
    }
  } finally {
    engine.close()
  }
  parentPort.postMessage({ timings, okCount, count: queries.length })
  process.exit(0)
}

const PRESETS = {
  smoke: 500_000,
  '10m': 10_000_000,
  '100m': 100_000_000,
  '200m': 200_000_000,
}

const { values } = parseArgs({
  options: {
    preset: { type: 'string', default: 'smoke' },
    'visible-tokens': { type: 'string' },
    out: { type: 'string' },
    'keep-store': { type: 'boolean', default: false },
  },
})

const targetVisibleTokens = values['visible-tokens']
  ? Number(values['visible-tokens'])
  : PRESETS[values.preset]

if (!Number.isSafeInteger(targetVisibleTokens) || targetVisibleTokens < 50_000) {
  throw new Error('Specify --preset smoke|10m|100m|200m or --visible-tokens >= 50000')
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex')

function nearestPercentile(arr, p) {
  if (arr.length === 0) return 0
  const sorted = [...arr].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))
  return Number(sorted[idx].toFixed(3))
}

function dirBytes(dir) {
  let logical = 0
  if (!existsSync(dir)) return logical
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) logical += dirBytes(p)
    else logical += statSync(p).size
  }
  return logical
}

const EN_MODS = ['alder', 'birch', 'cedar', 'cobalt', 'cypress', 'garnet', 'harbor', 'jasper', 'kestrel', 'linden', 'onyx', 'quartz', 'rowan', 'sable', 'spruce', 'topaz']
const ZH_MODS = ['青岚网关', '玄霜账本', '沧澜路由', '栖霞索引', '凌霄队列', '浮光存储', '丹霞哨兵', '云梦同步']

function generateRecord(ordinal) {
  let state = (Math.imul(ordinal + 1, 2654435761) ^ 0x9e3779b9) >>> 0
  const next = (mod) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return (state >>> 8) % mod
  }
  const isZh = ordinal % 10 < 3
  const bucket = ordinal % 20 // 45% short, 40% medium, 15% long
  const paragraphsCount = bucket < 9 ? 3 + next(4) : bucket < 17 ? 18 + next(14) : 65 + next(35)
  const id = `r5-rec-${String(ordinal).padStart(6, '0')}`
  const cold = ordinal % 5 < 3
  const sourceGroup = `synthetic://r5/source-${ordinal % 128}`
  const version = `rev-${(ordinal % 4) + 1}`

  const lines = []
  let title
  let summary
  if (isZh) {
    const mod = ZH_MODS[next(ZH_MODS.length)]
    title = `${mod} 巡检记录 batch-${ordinal} (${version})`
    summary = `${mod} 第 ${ordinal} 轮状态同步、连接超时与校验回执摘要`
    for (let i = 0; i < paragraphsCount; i += 1) {
      lines.push(`[段落 ${i + 1}] ${mod} 节点组 slot-${next(32)} 在批次 ${ordinal}-${i} 完成 WAL 刷盘耗时 ${12 + next(480)} ms，扫描条目 ${100 + next(9000)}，唯一校验锚点锚定为 sig-${ordinal}-${i}-${state.toString(16)}。`)
    }
  } else {
    const mod = EN_MODS[next(EN_MODS.length)]
    title = `${mod} subsystem telemetry batch-${ordinal} (${version})`
    summary = `Operational summary for ${mod} batch-${ordinal} (${version})`
    for (let i = 0; i < paragraphsCount; i += 1) {
      lines.push(`[section ${i + 1}] In ${mod} partition-${next(32)}, batch ${ordinal}:${i} settled in ${10 + next(650)} ms across ${80 + next(8000)} entries with receipt anchor rx-${ordinal}-${i}-${state.toString(16)}.`)
    }
  }
  const body = lines.join('\n\n')
  return {
    id,
    kind: ['episode', 'fact', 'decision', 'procedure'][ordinal % 4],
    title,
    summary,
    body,
    cold,
    source: sourceGroup,
    version,
    tokens: estimateTokens(`${title}\n${body}`),
  }
}

async function runConcurrencyWave(concurrency, payload, queriesPerWorker) {
  const start = performance.now()
  const workers = []
  for (let w = 0; w < concurrency; w += 1) {
    const rotated = queriesPerWorker.map((_, idx) => queriesPerWorker[(idx + w * 3) % queriesPerWorker.length])
    workers.push(new Promise((resolveWorker, rejectWorker) => {
      const worker = new Worker(fileURLToPath(import.meta.url), {
        workerData: { ...payload, queries: rotated },
      })
      worker.once('message', resolveWorker)
      worker.once('error', rejectWorker)
    }))
  }
  const results = await Promise.all(workers)
  const wallMs = performance.now() - start
  const allTimings = results.flatMap((r) => r.timings)
  const totalQueries = results.reduce((acc, r) => acc + r.count, 0)
  const totalOk = results.reduce((acc, r) => acc + r.okCount, 0)
  return {
    concurrency,
    totalQueries,
    accuracy: Number((totalOk / Math.max(1, totalQueries)).toFixed(4)),
    wallMs: Number(wallMs.toFixed(2)),
    qps: Number(((totalQueries / wallMs) * 1000).toFixed(2)),
    p50Ms: nearestPercentile(allTimings, 0.50),
    p95Ms: nearestPercentile(allTimings, 0.95),
    p99Ms: nearestPercentile(allTimings, 0.99),
  }
}

async function main() {
  const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)))
  let gitCommit = 'unknown'
  try {
    gitCommit = execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {}

  const workDir = mkdtempSync(join(tmpdir(), 'memex-r5-scale-'))
  const storeRoot = join(workDir, 'store')
  const wsMain = join(workDir, 'ws-main')
  const wsForeign = join(workDir, 'ws-foreign')
  mkdirSync(wsMain, { recursive: true })
  mkdirSync(wsForeign, { recursive: true })

  const wsKey = memoryWorkspaceKey(wsMain, 'r5-reader')
  const foreignWsKey = memoryWorkspaceKey(wsForeign, 'r5-foreign')

  const bodyDigests = new Set()
  let visibleTokens = 0
  let visibleRecords = 0
  let coldRecords = 0

  const buildStart = performance.now()
  const store = new LocalStoreCore({ root: storeRoot, capacityTokens: 500_000_000, sessionCapacityTokens: 50_000_000 })

  const sentinels = [
    {
      id: 'sentinel-ticket-42', kind: 'decision', title: 'Gateway incident ticket-42 resolution',
      summary: 'Exact ticket-42 timeout fix', body: 'Resolved gateway incident ticket-42 by setting drain timeout to 45s.',
      workspaceKey: wsKey, workspace: wsMain, scope: 'workspace', sessionId: '', status: 'active',
      source: 'synthetic://r5/sentinel-tickets', version: 'rev-2', cold: false,
    },
    {
      id: 'sentinel-ticket-421', kind: 'decision', title: 'Gateway incident ticket-421 resolution',
      summary: 'Near-collision ticket-421 fix', body: 'Resolved gateway incident ticket-421 by setting drain timeout to 90s.',
      workspaceKey: wsKey, workspace: wsMain, scope: 'workspace', sessionId: '', status: 'active',
      source: 'synthetic://r5/sentinel-tickets', version: 'rev-2', cold: false,
    },
    {
      id: 'sentinel-zh-active', kind: 'decision', title: '昆仑网关生产限流配额',
      summary: '昆仑网关限流现行阈值', body: '昆仑网关生产环境限流阈值核定为 3200 QPS（签章 KUNLUN-3200）。',
      workspaceKey: wsKey, workspace: wsMain, scope: 'workspace', sessionId: '', status: 'active',
      source: 'synthetic://r5/kunlun-rate', version: 'rev-3', cold: true,
    },
    {
      id: 'sentinel-zh-superseded', kind: 'decision', title: '昆仑网关生产限流配额',
      summary: '昆仑网关早期阈值', body: '昆仑网关早期限流阈值曾为 800 QPS，已废止。',
      workspaceKey: wsKey, workspace: wsMain, scope: 'workspace', sessionId: '', status: 'superseded',
      source: 'synthetic://r5/kunlun-rate', version: 'rev-1', cold: true,
    },
    {
      id: 'sentinel-foreign-ws', kind: 'decision', title: 'Gateway incident ticket-42 foreign override',
      summary: 'Foreign workspace record', body: 'Foreign workspace secret FOREIGN-LEAK-999.',
      workspaceKey: foreignWsKey, workspace: wsForeign, scope: 'workspace', sessionId: '', status: 'active',
      source: 'synthetic://r5/sentinel-tickets', version: 'rev-9', cold: false,
    },
    {
      id: 'sentinel-foreign-session', kind: 'decision', title: 'Private session credential vault-88',
      summary: 'Private session credential', body: 'Private session secret PRIV-SESSION-88.',
      workspaceKey: wsKey, workspace: wsMain, scope: 'session', sessionId: 'r5-other-session', status: 'active',
      source: 'synthetic://r5/private-vault', version: 'rev-1', cold: false,
    },
  ]

  for (const s of sentinels) {
    const digest = sha256(s.body)
    bodyDigests.add(digest)
    const written = store.write({
      id: s.id, kind: s.kind, title: s.title, summary: s.summary, useWhen: s.summary, body: s.body,
      status: s.status, workspaceKey: s.workspaceKey, workspace: s.workspace, scope: s.scope, sessionId: s.sessionId,
      provenance: { evidence: { source: s.source, version: s.version, observedAt: '2026-11-01T00:00:00.000Z' } },
    })
    if (s.cold) store.archiveCold(s.id)
    if (s.workspaceKey === wsKey && (s.scope === 'workspace' || s.sessionId === 'r5-reader')) {
      visibleTokens += written.tokens
      visibleRecords += 1
      if (s.cold) coldRecords += 1
    }
  }

  for (let t = 0; t < 100; t += 1) {
    const body = `Tied verification fixture cuerpo-${String(t).padStart(2, '0')} shared metric 771 ms.`
    const digest = sha256(body)
    assert.ok(!bodyDigests.has(digest))
    bodyDigests.add(digest)
    const written = store.write({
      id: `sentinel-tie-${String(t).padStart(2, '0')}`,
      kind: 'fact', title: 'Uniform tie ledger', summary: 'Shared metric 771 ms', useWhen: 'Shared metric 771 ms',
      body, status: 'active', workspaceKey: wsKey, workspace: wsMain, scope: 'workspace', sessionId: '',
      provenance: { evidence: { source: 'synthetic://r5/tie-source', version: t < 50 ? 'v-zeta' : 'v-alpha', observedAt: '2026-11-02T00:00:00.000Z' } },
    })
    visibleTokens += written.tokens
    visibleRecords += 1
  }

  const sampledAnchors = []
  let ordinal = 0
  while (visibleTokens < targetVisibleTokens) {
    const rec = generateRecord(ordinal)
    const digest = sha256(rec.body)
    assert.ok(!bodyDigests.has(digest), `Duplicate synthetic body at ${ordinal}`)
    bodyDigests.add(digest)
    const written = store.write({
      id: rec.id, kind: rec.kind, title: rec.title, summary: rec.summary, useWhen: rec.summary,
      body: rec.body, status: 'active', workspaceKey: wsKey, workspace: wsMain, scope: 'workspace', sessionId: '',
      provenance: { evidence: { source: rec.source, version: rec.version, observedAt: '2026-11-05T00:00:00.000Z' } },
    })
    if (rec.cold) {
      store.archiveCold(rec.id)
      coldRecords += 1
    }
    visibleTokens += written.tokens
    visibleRecords += 1
    if (ordinal % Math.max(1, Math.floor(targetVisibleTokens / 250_000)) === 0 && sampledAnchors.length < 24) {
      sampledAnchors.push({ id: rec.id, source: rec.source, version: rec.version, sha256: digest, title: rec.title })
    }
    ordinal += 1
  }
  store.enableLevel('r5-reader', 'l2')
  store.enableLevel('r5-reader', 'l3')
  store.close()
  const buildMs = Number((performance.now() - buildStart).toFixed(2))

  const startupT0 = performance.now()
  const verifyEngine = new AgentMemory({ root: storeRoot, cwd: wsMain, sessionId: 'r5-reader', levels: ['l2', 'l3'] })
  const facets = verifyEngine.stats().facets
  const startupMs = Number((performance.now() - startupT0).toFixed(2))
  assert.equal(facets.count, visibleRecords)

  for (const sample of sampledAnchors) {
    const opened = verifyEngine.open({ id: sample.id, maxChars: 240_000 })
    assert.ok(opened, `Missing sampled record ${sample.id}`)
    assert.equal(sha256(opened.body), sample.sha256, `Readback SHA-256 mismatch on ${sample.id}`)
  }
  assert.equal(verifyEngine.open({ id: 'sentinel-foreign-ws' }), undefined)
  assert.equal(verifyEngine.open({ id: 'sentinel-foreign-session' }), undefined)

  const tieUnscoped = verifyEngine.search({ query: 'Shared metric "771 ms"', evidenceSearch: true, limit: 5 }).hits.map((h) => h.id)
  const tieScoped = verifyEngine.search({ query: 'Shared metric "771 ms"', source: 'synthetic://r5/tie-source', evidenceSearch: true, limit: 5 }).hits.map((h) => h.id)
  assert.equal(tieScoped.length, 5)
  assert.deepEqual(tieScoped, tieUnscoped)

  const workload = [
    { query: 'Gateway incident ticket-42 drain timeout', source: 'synthetic://r5/sentinel-tickets', version: 'rev-2', expectedId: 'sentinel-ticket-42' },
    { query: 'Gateway incident ticket-421 drain timeout', source: 'synthetic://r5/sentinel-tickets', version: 'rev-2', expectedId: 'sentinel-ticket-421' },
    { query: '昆仑网关的限流阈值是多少？', source: 'synthetic://r5/kunlun-rate', version: 'rev-3', expectedId: 'sentinel-zh-active' },
    { query: 'Gateway incident ticket-42', source: 'synthetic://r5/sentinel-tickets', version: 'rev-9', expectedId: null },
    { query: 'Private session credential vault-88', source: 'synthetic://r5/private-vault', version: 'rev-1', expectedId: null },
    { query: 'Marigold Narrows post recovery confirmation signature', expectedId: null },
    ...sampledAnchors.slice(0, 18).map((s) => ({
      query: s.title,
      source: s.source,
      version: s.version,
      expectedId: s.id,
    })),
  ]

  const incTimings = []
  for (let k = 0; k < 30; k += 1) {
    const t0 = performance.now()
    const w = verifyEngine.write({
      id: `r5-inc-${k}`,
      kind: 'fact',
      title: `Incremental post-index write #${k}`,
      summary: `Incremental write check ${k}`,
      body: `Incremental maintenance record ${k} persisted with token anchor inc-anchor-${k}.`,
      provenance: { evidence: { source: 'synthetic://r5/incremental', version: 'rev-1' } },
    })
    incTimings.push(performance.now() - t0)
    visibleTokens += w.tokens
    visibleRecords += 1
  }
  verifyEngine.close()

  const unscopedEvidenceWaves = []
  const scopedEvidenceWaves = []
  const scopedPlusR1VerifyWaves = []
  for (const c of [1, 4, 16]) {
    unscopedEvidenceWaves.push(await runConcurrencyWave(c, {
      root: storeRoot, cwd: wsMain, sessionId: 'r5-reader', useScopes: false, evidenceSearch: true, verifyEvidence: false,
    }, workload))
    scopedEvidenceWaves.push(await runConcurrencyWave(c, {
      root: storeRoot, cwd: wsMain, sessionId: 'r5-reader', useScopes: true, evidenceSearch: true, verifyEvidence: false,
    }, workload))
    scopedPlusR1VerifyWaves.push(await runConcurrencyWave(c, {
      root: storeRoot, cwd: wsMain, sessionId: 'r5-reader', useScopes: true, evidenceSearch: true, verifyEvidence: true,
    }, workload))
  }

  const indexDbBytes = statSync(join(storeRoot, 'index.db')).size
    + (existsSync(join(storeRoot, 'index.db-wal')) ? statSync(join(storeRoot, 'index.db-wal')).size : 0)
  const totalStoreBytes = dirBytes(storeRoot)
  const peakRssMiB = Number((process.memoryUsage.rss() / (1024 * 1024)).toFixed(2))

  const report = {
    schemaVersion: 'archive-scale-v1-report-1.0',
    generatedAtUtc: new Date().toISOString(),
    gitCommit,
    nodeVersion: process.version,
    tokenizerEstimate: 'Memex profile estimateTokens (ceil(chars/4))',
    preset: values.preset,
    isCalibrationSmoke: targetVisibleTokens < 10_000_000,
    hardware: {
      cpuModel: cpus()[0]?.model ?? 'unknown',
      cpuCores: cpus().length,
      totalRamGiB: Number((totalmem() / (1024 ** 3)).toFixed(2)),
    },
    corpus: {
      targetVisibleTokens,
      actualVisibleTokens: visibleTokens,
      visibleRecords,
      coldRecords,
      uniqueBodiesVerified: bodyDigests.size,
      buildMs,
      coldReopenStartupMs: startupMs,
    },
    storageBytes: {
      sqliteIndexAndWalBytes: indexDbBytes,
      sqliteIndexMiB: Number((indexDbBytes / (1024 * 1024)).toFixed(2)),
      totalStoreLogicalBytes: totalStoreBytes,
      totalStoreMiB: Number((totalStoreBytes / (1024 * 1024)).toFixed(2)),
      peakProcessRssMiB: peakRssMiB,
    },
    integrityChecks: {
      sampledReadbackSha256Verified: sampledAnchors.length,
      crossWorkspaceDenied: true,
      crossSessionDenied: true,
      v066RowidTieBreakVerified: true,
    },
    incrementalWrites: {
      count: incTimings.length,
      p50Ms: nearestPercentile(incTimings, 0.50),
      p95Ms: nearestPercentile(incTimings, 0.95),
      p99Ms: nearestPercentile(incTimings, 0.99),
    },
    concurrencyMatrix: {
      evidenceUnscoped: unscopedEvidenceWaves,
      evidenceSourceScopedV066: scopedEvidenceWaves,
      evidenceScopedPlusR1Verify: scopedPlusR1VerifyWaves,
    },
  }

  if (values.out) {
    const outPath = resolve(values.out)
    mkdirSync(resolve(outPath, '..'), { recursive: true })
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8')
  }

  if (!values['keep-store']) {
    rmSync(workDir, { recursive: true, force: true })
  }

  process.stdout.write(JSON.stringify(report, null, 2) + '\n')
}

await main()
