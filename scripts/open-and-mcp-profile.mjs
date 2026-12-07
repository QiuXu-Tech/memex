/**
 * T08 quantitative profile: measures store open phases (healthy reopen vs cold/hot scan,
 * writer contention) and real stdio MCP c1/c4/c16 queue/service/serialization timings.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { AgentMemory } from '../packages/memex-core/lib/engine.js'
import { LocalStoreCore } from '../packages/memex-core/lib/store.js'
import { runMcpConcurrentLoad } from './bench/mcp-load.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_ENTRY = join(REPO_ROOT, 'packages/memex-mcp/bin/server.mjs')

function quantile(sorted, q) {
  if (sorted.length === 0) return null
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  const frac = pos - lo
  return Number((sorted[lo] * (1 - frac) + sorted[hi] * frac).toFixed(3))
}

function summarizeNums(arr) {
  const valid = arr.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b)
  return {
    n: valid.length,
    p50: quantile(valid, 0.5),
    p95: quantile(valid, 0.95),
    p99: quantile(valid, 0.99),
    max: valid.length > 0 ? valid[valid.length - 1] : null,
  }
}

async function runProfile(modeLabel, outPath) {
  const workDir = mkdtempSync(join(tmpdir(), 'memex-t08-prof-'))
  const storeRoot = join(workDir, 'store')
  const wsDir = join(workDir, 'ws')
  try {
    const recordCount = 2400
    const seedT0 = performance.now()
    const seed = new AgentMemory({ root: storeRoot, cwd: wsDir, sessionId: 'prof-sess', levels: ['l2', 'l3'] })
    const writtenIds = []
    for (let i = 0; i < recordCount; i += 1) {
      const rec = seed.write({
        kind: i % 3 === 0 ? 'decision' : 'fact',
        title: `Gateway route-${i} timeout policy`,
        summary: `Route ${i} enforces upstream timeout ${1200 + (i % 90)}ms on bucket-${i % 16}`,
        body: `Canonical route-${i} specification: upstreamTimeoutMs=${1200 + (i % 90)}, maxRetries=${(i % 4) + 1}, sourceBucket=bucket-${i % 16}.`,
        scope: 'workspace',
        provenance: { evidence: { source: `doc://gateway/bucket-${i % 16}`, version: `rev-${(i % 3) + 1}` } },
      })
      writtenIds.push(rec.id)
    }
    // Cold-archive 600 records so open-time cold abstract scan is also exercised
    for (let i = 0; i < 600; i += 1) {
      seed.store.archiveCold(writtenIds[i])
    }
    const seedOpenReceipt = seed.openReceipt
    seed.close()
    const seedMs = Number((performance.now() - seedT0).toFixed(2))

    // Measure 15 healthy reopens
    const reopenReceipts = []
    for (let i = 0; i < 15; i += 1) {
      const st = new LocalStoreCore({ root: storeRoot, capacityTokens: 100_000_000 })
      st.database()
      reopenReceipts.push(st.lastOpenReceipt)
      st.close()
    }

    // Measure writer contention behavior
    let writerContention = { succeeded: false, error: null, elapsedMs: null, receipt: null }
    const writerDb = new DatabaseSync(join(storeRoot, 'index.db'))
    writerDb.exec('PRAGMA journal_mode = WAL')
    writerDb.exec('BEGIN IMMEDIATE')
    const wcT0 = performance.now()
    try {
      const reader = new LocalStoreCore({ root: storeRoot, capacityTokens: 100_000_000, busyTimeoutMs: 150 })
      try {
        reader.search({
          workspaceKey: seed.workspaceKey,
          scopes: ['workspace'],
          source: 'doc://gateway/bucket-1',
          query: 'route-1',
          evidenceSearch: true,
        })
        writerContention = {
          succeeded: true,
          error: null,
          elapsedMs: Number((performance.now() - wcT0).toFixed(3)),
          receipt: reader.lastOpenReceipt,
        }
      } finally {
        reader.close()
      }
    } catch (err) {
      writerContention = {
        succeeded: false,
        error: err instanceof Error ? err.message : String(err),
        elapsedMs: Number((performance.now() - wcT0).toFixed(3)),
        receipt: null,
      }
    } finally {
      writerDb.exec('ROLLBACK')
      writerDb.close()
    }

    // Measure MCP load across c1, c4, c16
    const mcpByConcurrency = {}
    for (const c of [1, 4, 16]) {
      const requests = Array.from({ length: 160 }, (_, idx) => ({
        queryId: `prof-c${c}-${idx}`,
        independentId: `ind-${idx % 32}`,
        arguments: {
          query: `route-${idx % 320} timeout ${1200 + ((idx % 320) % 90)}ms`,
          source: `doc://gateway/bucket-${(idx % 320) % 16}`,
          limit: 5,
        },
      }))
      const load = await runMcpConcurrentLoad({
        serverEntry: SERVER_ENTRY,
        serverArgs: [
          '--root', storeRoot,
          '--cwd', wsDir,
          '--session', 'prof-sess',
          '--levels', 'l2,l3',
          '--evidence-search',
          '--stage-timing',
        ],
        cwd: REPO_ROOT,
        requests,
        warmupRequests: requests.slice(0, 4).map((r) => ({ arguments: r.arguments })),
        concurrency: c,
        requestTimeoutMs: 15_000,
        hasServerStageInstrumentation: true,
        uninstrumentedReason: null,
      })
      mcpByConcurrency[`c${c}`] = {
        startupMs: load.startupMs,
        steadyStateWallMs: load.steadyStateWallMs,
        errorCount: load.samples.filter((s) => s.error !== null).length,
        osVmHwmMib: load.osVmHwmMib,
        clientElapsedMs: summarizeNums(load.samples.map((s) => s.clientElapsedMs)),
        queueMs: summarizeNums(load.samples.map((s) => s.queueMs)),
        serviceMs: summarizeNums(load.samples.map((s) => s.serviceMs)),
        serializationMs: summarizeNums(load.samples.map((s) => s.serializationMs)),
        eventLoopLagMs: summarizeNums(load.samples.map((s) => s.eventLoopLagMs)),
      }
    }

    const result = {
      mode: modeLabel,
      generatedAt: new Date().toISOString(),
      nodeVersion: process.version,
      sqliteVersion: new DatabaseSync(':memory:').prepare('SELECT sqlite_version() AS v').get().v,
      corpus: { totalRecords: recordCount, coldRecords: 600, seedMs },
      initialOpenReceipt: seedOpenReceipt,
      healthyReopenSummary: {
        samples: reopenReceipts.length,
        fastPathCount: reopenReceipts.filter((r) => r?.fastPath === true).length,
        writesDuringOpenMedian: summarizeNums(reopenReceipts.map((r) => r?.writesDuringOpen)).p50,
        readyMs: summarizeNums(reopenReceipts.map((r) => r?.readyMs)),
        recoveryMs: summarizeNums(reopenReceipts.map((r) => r?.recoveryMs)),
        migrationMs: summarizeNums(reopenReceipts.map((r) => r?.migrationMs)),
        maintenanceMs: summarizeNums(reopenReceipts.map((r) => r?.maintenanceMs)),
      },
      writerContention,
      mcpLoad: mcpByConcurrency,
    }

    if (outPath) {
      writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`)
    }
    console.log(JSON.stringify(result, null, 2))
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

const args = process.argv.slice(2)
const modeIdx = args.indexOf('--mode')
const outIdx = args.indexOf('--out')
await runProfile(
  modeIdx >= 0 ? args[modeIdx + 1] : 'current',
  outIdx >= 0 ? args[outIdx + 1] : null,
)
