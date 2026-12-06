import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgentMemory } from '../packages/memex-core/lib/engine.js'
import { runMcpConcurrentLoad } from '../scripts/bench/mcp-load.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_ENTRY = join(REPO_ROOT, 'packages/memex-mcp/bin/server.mjs')

function spawnTrackedMcp(args) {
  const child = spawn(process.execPath, [SERVER_ENTRY, ...args], {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-8192)
  })
  const responses = new Map()
  const waiters = new Map()
  const rl = createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    const msg = JSON.parse(line)
    if (msg.id !== undefined) {
      responses.set(msg.id, msg)
      const w = waiters.get(msg.id)
      if (w) {
        waiters.delete(msg.id)
        clearTimeout(w.timer)
        w.resolve(msg)
      }
    }
  })
  const exitPromise = new Promise((resolveExit) => {
    child.once('exit', (code, signal) => {
      for (const [, w] of waiters) {
        clearTimeout(w.timer)
        w.reject(new Error(`MCP exited early (${code}/${signal}): ${stderr}`))
      }
      waiters.clear()
      resolveExit({ code, signal })
    })
  })
  const waitId = (id, timeoutMs = 8000) => {
    if (responses.has(id)) return Promise.resolve(responses.get(id))
    return new Promise((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => {
        waiters.delete(id)
        rejectMsg(new Error(`RPC ${id} timed out; stderr=${stderr}`))
      }, timeoutMs)
      waiters.set(id, { resolve: resolveMsg, reject: rejectMsg, timer })
    })
  }
  const close = async () => {
    try { child.stdin.end() } catch {}
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
    }, 1500)
    await exitPromise
    clearTimeout(killTimer)
    rl.close()
  }
  return { child, waitId, close }
}

test('T08: real stdio MCP handles 1, 4, and 16 outstanding requests with stage timing and 1-to-1 ID pairing', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'memex-mcp-load-'))
  const storeRoot = join(workDir, 'store')
  const wsDir = join(workDir, 'ws')
  try {
    const seed = new AgentMemory({ root: storeRoot, cwd: wsDir, sessionId: 'seed-sess', levels: ['l2', 'l3'] })
    for (let i = 0; i < 40; i += 1) {
      seed.write({
        kind: i % 2 === 0 ? 'fact' : 'decision',
        title: `Service shard-${i} configuration`,
        summary: `Shard ${i} uses port ${8100 + i} and retry budget ${(i % 5) + 2}`,
        body: `Operational spec for shard-${i}: listenPort=${8100 + i}, retryBudget=${(i % 5) + 2}, region=ap-northeast-1.`,
        scope: 'workspace',
        provenance: { evidence: { source: `doc://ops/shard-${i % 8}`, version: 'rev-1' } },
      })
    }
    seed.close()

    for (const concurrency of [1, 4, 16]) {
      const requests = Array.from({ length: 32 }, (_, idx) => ({
        queryId: `q-${concurrency}-${idx}`,
        independentId: `ind-${idx % 16}`,
        arguments: {
          query: `shard-${idx % 40} port ${8100 + (idx % 40)}`,
          source: `doc://ops/shard-${(idx % 40) % 8}`,
          limit: 5,
        },
      }))

      const res = await runMcpConcurrentLoad({
        serverEntry: SERVER_ENTRY,
        serverArgs: [
          '--root', storeRoot,
          '--cwd', wsDir,
          '--session', 'load-sess',
          '--levels', 'l2,l3',
          '--evidence-search',
          '--stage-timing',
        ],
        cwd: REPO_ROOT,
        requests,
        warmupRequests: [{ arguments: { query: 'shard-0 port 8100', limit: 5 } }],
        concurrency,
        requestTimeoutMs: 10_000,
        hasServerStageInstrumentation: true,
        uninstrumentedReason: null,
      })

      assert.equal(res.resourceAborted, false)
      assert.equal(res.samples.length, 32)
      for (let i = 0; i < res.samples.length; i += 1) {
        const s = res.samples[i]
        assert.equal(s.queryId, `q-${concurrency}-${i}`)
        assert.equal(s.error, null, `unexpected error at c=${concurrency} idx=${i}: ${s.error}`)
        assert.ok(typeof s.clientElapsedMs === 'number' && s.clientElapsedMs >= 0)
        assert.ok(typeof s.queueMs === 'number' && s.queueMs >= 0, 'queueMs must be recorded under --stage-timing')
        assert.ok(typeof s.serviceMs === 'number' && s.serviceMs >= 0, 'serviceMs must be recorded under --stage-timing')
        assert.ok(typeof s.serializationMs === 'number' && s.serializationMs >= 0, 'serializationMs must be recorded under --stage-timing')
        assert.ok(s.hitIds.length >= 1, `expected at least 1 hit for ${s.queryId}`)
      }
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('T08: pipelined mixed write, read-after-write, compress, and restore preserve data integrity and ID order', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'memex-mcp-mixed-'))
  const storeRoot = join(workDir, 'store')
  const wsDir = join(workDir, 'ws')
  try {
    const seed = new AgentMemory({ root: storeRoot, cwd: wsDir, sessionId: 'mix-sess', levels: ['l2', 'l3'], capacityTokens: 200 })
    const recOld = seed.write({
      kind: 'fact',
      title: 'COLD_CANDIDATE_991',
      summary: 'Old hot record to cold-compress and restore',
      body: 'Body content for COLD_CANDIDATE_991 with exact SHA check. '.repeat(20),
      scope: 'workspace',
    })
    const expectedBodySha = createHash('sha256').update(seed.open({ id: recOld.id, maxChars: 50000 }).body).digest('hex')
    seed.close()

    const session = spawnTrackedMcp([
      '--root', storeRoot,
      '--cwd', wsDir,
      '--session', 'mix-sess',
      '--levels', 'l2,l3',
      '--capacity', '200',
      '--all-tools',
      '--evidence-search',
      '--evidence-verify',
      '--stage-timing',
    ])
    try {
      session.child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'mcp-mixed-test', version: '1.0' } },
      }) + '\n')
      const initMsg = await session.waitId(1)
      assert.equal(initMsg.error, undefined)
      session.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n')

      const burst = [
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_write', arguments: { kind: 'decision', title: 'FRESH_WRITE_442', summary: 'Fresh write 442', body: 'Freshly pipelined decision 442.', scope: 'workspace', evidence: { source: 'doc://mix/442', version: 'v1' } } } },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'FRESH_WRITE_442', source: 'doc://mix/442' } } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'memory_compress', arguments: { level: 'l3', targetRatio: 0.1, minAgeMs: 0 } } },
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'memory_restore', arguments: { id: recOld.id } } },
        { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'memory_open', arguments: { id: recOld.id, maxChars: 50000 } } },
        { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'COLD_CANDIDATE_991' } } },
      ]
      session.child.stdin.write(burst.map((m) => JSON.stringify(m)).join('\n') + '\n')

      const results = await Promise.all([2, 3, 4, 5, 6, 7].map((id) => session.waitId(id)))
      for (const msg of results) {
        assert.equal(msg.error, undefined, JSON.stringify(msg))
        assert.notEqual(msg.result?.isError, true, JSON.stringify(msg))
      }
      assert.match(results[1].result.content[0].text, /FRESH_WRITE_442/, 'read-after-write must observe newly written record')
      assert.match(results[2].result.content[0].text, /cold-moved 1 records/)
      assert.match(results[3].result.content[0].text, new RegExp(`Restored ${recOld.id}`))
    } finally {
      await session.close()
    }

    const check = new AgentMemory({ root: storeRoot, cwd: wsDir, sessionId: 'mix-sess', levels: ['l2', 'l3'] })
    const reopenedBody = check.open({ id: recOld.id, maxChars: 50000 }).body
    assert.equal(createHash('sha256').update(reopenedBody).digest('hex'), expectedBodySha)
    check.close()
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})

test('T08: bounded MCP admission queue returns explicit retryable overflow errors without losing request IDs', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'memex-mcp-admission-'))
  const storeRoot = join(workDir, 'store')
  const wsDir = join(workDir, 'ws')
  try {
    const seed = new AgentMemory({ root: storeRoot, cwd: wsDir, sessionId: 'adm-sess', levels: ['l3'] })
    for (let i = 0; i < 20; i += 1) {
      seed.write({ kind: 'fact', title: `Admission item ${i}`, body: `Payload ${i} `.repeat(50), scope: 'workspace' })
    }
    seed.close()

    const session = spawnTrackedMcp([
      '--root', storeRoot,
      '--cwd', wsDir,
      '--session', 'adm-sess',
      '--levels', 'l3',
      '--max-outstanding', '1',
      '--queue-limit', '2',
      '--request-deadline-ms', '5000',
    ])
    try {
      session.child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'adm-test', version: '1.0' } },
      }) + '\n')
      const initRes = await session.waitId(1)
      assert.equal(initRes.error, undefined)

      const ids = [10, 11, 12, 13, 14, 15, 16, 17]
      const chunk = ids.map((id) => JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'memory_search', arguments: { query: 'Admission item' } },
      })).join('\n') + '\n'
      session.child.stdin.write(chunk)

      const burstReplies = await Promise.all(ids.map((id) => session.waitId(id)))
      assert.equal(burstReplies.length, ids.length)
      for (let i = 0; i < ids.length; i += 1) {
        assert.equal(burstReplies[i].id, ids[i], 'every request ID must be accounted for 1-to-1')
      }
      const okCount = burstReplies.filter((m) => m.result !== undefined).length
      const overflowReplies = burstReplies.filter((m) => m.error !== undefined)
      assert.equal(okCount, 3, '1 active + 2 queued requests should succeed')
      assert.equal(overflowReplies.length, 5, '5 excess requests should receive explicit retryable overflow errors')
      for (const ov of overflowReplies) {
        assert.equal(ov.error.code, -32001)
        assert.match(ov.error.message, /server_overloaded/)
        assert.equal(ov.error.data?.retryable, true)
        assert.equal(ov.error.data?.maxOutstanding, 1)
        assert.equal(ov.error.data?.queueLimit, 2)
        assert.equal(ov.error.data?.requestDeadlineMs, 5000)
      }

      session.child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 99,
        method: 'tools/call',
        params: { name: 'memory_search', arguments: { query: 'Admission item 0' } },
      }) + '\n')
      const followUp = await session.waitId(99)
      assert.equal(followUp.error, undefined)
    } finally {
      await session.close()
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
})
