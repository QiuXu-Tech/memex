import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  aggregateScaleSamples,
  computePeakRssSummary,
  renderScaleReportMarkdown,
  validateScaleReceiptConsistency,
} from '../scripts/bench/manifest.mjs'
import { runMcpConcurrentLoad } from '../scripts/bench/mcp-load.mjs'

test('T03-1: startup latency is excluded from steady-state serviceMs/clientElapsedMs and errors stay in denominator', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'memex-scale-test-'))
  try {
    const fakeServer = join(tmp, 'fake-mcp.mjs')
    writeFileSync(fakeServer, `
      import { createInterface } from 'node:readline'
      const rl = createInterface({ input: process.stdin })
      let initialized = false
      rl.on('line', (line) => {
        const msg = JSON.parse(line)
        if (msg.id === undefined) return
        if (msg.method === 'initialize') {
          // Simulate 120ms cold store open during startup
          setTimeout(() => {
            initialized = true
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'memex', version: '0.67.0' } } }) + '\\n')
          }, 120)
          return
        }
        const q = msg.params?.arguments?.query ?? ''
        if (q === 'FAIL_TIMEOUT') return
        if (q === 'FAIL_ERROR') {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'boom' } }) + '\\n')
          return
        }
        setTimeout(() => {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              content: [{ type: 'text', text: '1. rec-1 [active] · hit' }],
              structuredContent: { hits: [{ id: 'rec-1' }] },
            },
          }) + '\\n')
        }, 5)
      })
    `)

    const requests = [
      { queryId: 'q1', independentId: 'q1', arguments: { query: 'ok-1', limit: 5 } },
      { queryId: 'q2', independentId: 'q2', arguments: { query: 'ok-2', limit: 5 } },
      { queryId: 'q3', independentId: 'q3', arguments: { query: 'FAIL_ERROR', limit: 5 } },
      { queryId: 'q4', independentId: 'q4', arguments: { query: 'FAIL_TIMEOUT', limit: 5 } },
    ]
    const loadRes = await runMcpConcurrentLoad({
      nodeBin: process.execPath,
      serverEntry: fakeServer,
      serverArgs: [],
      cwd: tmp,
      requests,
      concurrency: 2,
      requestTimeoutMs: 80,
      sampleIntervalMs: 10,
      hasServerStageInstrumentation: false,
      uninstrumentedReason: 'unmodified_b66_baseline',
    })

    assert.ok(loadRes.startupMs >= 100, `startupMs (${loadRes.startupMs}) must capture >=100ms init cost`)
    const okSamples = loadRes.samples.filter((s) => s.error === null)
    assert.equal(okSamples.length, 2)
    for (const s of okSamples) {
      assert.ok(s.clientElapsedMs < 80, `steady-state clientElapsedMs (${s.clientElapsedMs}) must not include 120ms startup`)
      assert.equal(s.serviceMs, null)
      assert.equal(s.queueMs, null)
      assert.equal(s.uninstrumentedReason, 'unmodified_b66_baseline')
    }
    const agg = aggregateScaleSamples(loadRes.samples, { wallWindowMs: loadRes.steadyStateWallMs })
    assert.equal(agg.offeredCount, 4, 'offered denominator must retain all 4 requests')
    assert.equal(agg.completedOkCount, 2)
    assert.equal(agg.errorCount, 2, 'error + timeout must stay in errorCount')
    assert.equal(agg.timeoutCount, 1)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('T03-2: peak RSS tracks true maximum / OS HWM rather than final teardown sample', () => {
  const summary = computePeakRssSummary({
    sampledRssMib: [95.2, 412.8, 389.0, 108.4],
    sampleIntervalMs: 25,
    osVmHwmMib: 418.5,
  })
  assert.equal(summary.sampledPeakRssMib, 412.8, 'sampled peak must not use last sample 108.4')
  assert.equal(summary.finalSampleRssMib, 108.4)
  assert.equal(summary.osPeakRssMib, 418.5)
  assert.equal(summary.sampleIntervalMs, 25)
})

test('T03-3: report markdown is generated strictly from JSON without number drift or replay N inflation', () => {
  const receipt = {
    schemaVersion: 'memex-archive-scale-v2.0',
    preset: 'smoke',
    protocolVersion: 'v0.67-eval-protocol-1.0',
    cacheStatesTested: ['warm_process', 'restarted_process_warm_fs'],
    osColdControlledStatus: { status: 'not_executed', reason: 'no_drop_caches_privilege_in_container' },
    corpus: {
      visibleTokens: 501001,
      tokenEstimator: 'memex-profile-default-chars-div-4',
      totalRecords: 811,
      coldRecords: 409,
      uniqueBodies: 805,
      logicalBytes: 2145000,
    },
    mutationsProtocol: {
      expected: { insert: 20, update: 15, archive: 5, restore: 5, delete: 5 },
      executed: { insert: 20, update: 15, archive: 5, restore: 5, delete: 5 },
    },
    cells: [
      {
        cellId: 'smoke/shared-uniform/c1/warm_process/mcp',
        arm: 'B66',
        cacheState: 'warm_process',
        concurrency: 1,
        rounds: 2,
        offeredRequestsPerRound: 48,
        independentQualityN: 24,
        hasAcceptanceLayer: false,
        candidateTop5Recall: 0.9583,
        exactSupportRate: null,
        clientElapsedMs: { p50: 12.34, p95: 25.67, p99: 30.12 },
        errorCount: 0,
      },
    ],
  }
  validateScaleReceiptConsistency(receipt)
  const md = renderScaleReportMarkdown(receipt)
  assert.match(md, /501,001/)
  assert.doesNotMatch(md, /500,971/)
  assert.match(md, /811/)
  assert.match(md, /409/)
  assert.match(md, /independent_quality_n=24/)
  assert.match(md, /offered_per_round=48/)

  // Mismatched mutation counts vs protocol must throw
  const drifted = structuredClone(receipt)
  drifted.mutationsProtocol.executed.update = 0
  assert.throws(() => validateScaleReceiptConsistency(drifted), /mutation protocol mismatch/i)
})
