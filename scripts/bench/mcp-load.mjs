/**
 * Real stdio MCP concurrent load generator with separated startup timing,
 * continuous stderr drain, RSS high-water mark sampling, and full denominator accounting.
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { createInterface } from 'node:readline'

function readLinuxProcMemoryMib(pid) {
  try {
    const txt = readFileSync(`/proc/${pid}/status`, 'utf8')
    const rssMatch = txt.match(/^VmRSS:\s+(\d+)\s+kB/m)
    const hwmMatch = txt.match(/^VmHWM:\s+(\d+)\s+kB/m)
    return {
      rssMib: rssMatch ? Number(rssMatch[1]) / 1024 : null,
      hwmMib: hwmMatch ? Number(hwmMatch[1]) / 1024 : null,
    }
  } catch {
    return { rssMib: null, hwmMib: null }
  }
}

export async function runMcpConcurrentLoad({
  nodeBin = process.execPath,
  serverEntry,
  serverArgs = [],
  cwd = process.cwd(),
  env = process.env,
  requests = [],
  warmupRequests = [],
  concurrency = 1,
  requestTimeoutMs = 15_000,
  sampleIntervalMs = 25,
  rssAbortCeilingMib = null,
  hasServerStageInstrumentation = false,
  uninstrumentedReason = 'unmodified_b66_baseline',
}) {
  const spawnT0 = performance.now()
  const child = spawn(nodeBin, [serverEntry, ...serverArgs], {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const sampledRssMib = []
  let latestHwmMib = null
  let resourceAborted = false

  const sampleOnce = () => {
    if (!child.pid) return
    const { rssMib, hwmMib } = readLinuxProcMemoryMib(child.pid)
    if (rssMib !== null) sampledRssMib.push(rssMib)
    if (hwmMib !== null) latestHwmMib = Math.max(latestHwmMib ?? 0, hwmMib)
    if (rssAbortCeilingMib !== null && rssMib !== null && rssMib > rssAbortCeilingMib) {
      resourceAborted = true
      try { child.kill('SIGTERM') } catch {}
    }
  }

  const sampler = setInterval(sampleOnce, sampleIntervalMs)
  sampler.unref?.()

  let stderrBytes = 0
  let stderrTail = ''
  child.stderr.on('data', (chunk) => {
    stderrBytes += chunk.length
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-8192)
  })

  const pending = new Map()
  let nextRpcId = 1

  const rl = createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    let parsed
    try {
      parsed = JSON.parse(line)
    } catch {
      for (const [, entry] of pending) {
        clearTimeout(entry.timer)
        entry.resolve({ error: 'invalid_json', raw: null, elapsedMs: performance.now() - entry.t0 })
      }
      pending.clear()
      return
    }
    const waiter = pending.get(parsed?.id)
    if (waiter) {
      pending.delete(parsed.id)
      clearTimeout(waiter.timer)
      waiter.resolve({ error: null, raw: parsed, elapsedMs: performance.now() - waiter.t0 })
    }
  })

  const exitPromise = new Promise((resolveExit) => {
    child.once('exit', (code, signal) => {
      const errCode = resourceAborted ? 'resource_abort' : 'unexpected_eof'
      for (const [, entry] of pending) {
        clearTimeout(entry.timer)
        entry.resolve({ error: errCode, raw: null, elapsedMs: performance.now() - entry.t0 })
      }
      pending.clear()
      resolveExit({ code, signal })
    })
  })

  const sendRpc = (method, params, customTimeoutMs = requestTimeoutMs) => new Promise((resolveRpc) => {
    if (child.exitCode !== null || child.killed) {
      resolveRpc({ error: resourceAborted ? 'resource_abort' : 'process_exited', raw: null, elapsedMs: 0 })
      return
    }
    const id = nextRpcId++
    const t0 = performance.now()
    const timer = setTimeout(() => {
      if (pending.delete(id)) {
        resolveRpc({ error: 'request_timeout', raw: null, elapsedMs: performance.now() - t0 })
      }
    }, customTimeoutMs)
    pending.set(id, { resolve: resolveRpc, timer, t0 })
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    } catch {
      clearTimeout(timer)
      pending.delete(id)
      resolveRpc({ error: 'stdin_write_failed', raw: null, elapsedMs: performance.now() - t0 })
    }
  })

  let startupMs = 0
  let serverInfo = null
  let initError = null

  try {
    const initRes = await sendRpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'memex-scale-v2', version: '1.0' },
    }, Math.max(15_000, requestTimeoutMs * 4))
    startupMs = Number((performance.now() - spawnT0).toFixed(3))
    if (initRes.error || initRes.raw?.error) {
      initError = initRes.error ?? `rpc_error:${initRes.raw?.error?.message ?? 'init'}`
    } else {
      serverInfo = initRes.raw?.result?.serverInfo ?? null
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`)
    }

    if (!initError && warmupRequests.length > 0) {
      for (const w of warmupRequests) {
        await sendRpc('tools/call', { name: w.tool ?? 'memory_search', arguments: w.arguments })
      }
    }

    sampleOnce()
    const steadyStart = performance.now()
    const samples = new Array(requests.length)
    let cursor = 0

    const workerLoop = async () => {
      while (true) {
        const index = cursor++
        if (index >= requests.length) return
        const req = requests[index]
        if (initError || resourceAborted) {
          samples[index] = {
            queryId: req.queryId,
            independentId: req.independentId ?? req.queryId,
            clientElapsedMs: null,
            queueMs: null,
            serviceMs: null,
            serializationMs: null,
            eventLoopLagMs: null,
            uninstrumentedReason: hasServerStageInstrumentation ? null : uninstrumentedReason,
            error: resourceAborted ? 'resource_abort' : `aborted_after:${initError}`,
            hitIds: [],
            acceptedIds: [],
            verification: null,
          }
          continue
        }

        const res = await sendRpc('tools/call', { name: req.tool ?? 'memory_search', arguments: req.arguments })
        let err = res.error
        if (!err && res.raw?.error) err = `rpc_error:${res.raw.error.code ?? ''}:${res.raw.error.message ?? 'unknown'}`
        const resultObj = res.raw?.result
        if (!err && resultObj?.isError === true) {
          err = `tool_error:${String(resultObj?.content?.[0]?.text ?? '').slice(0, 80)}`
        }

        let hitIds = []
        let verification = null
        let stageDiag = null
        if (!err && resultObj) {
          const txt = String(resultObj?.content?.[0]?.text ?? '')
          hitIds = [...txt.matchAll(/^\d+\.\s+(\S+)\s+/gm)].map((m) => m[1])
          const sc = resultObj.structuredContent
          if (sc && typeof sc === 'object') {
            verification = sc.verification ?? null
            stageDiag = sc._stageTiming ?? null
            if (hitIds.length === 0 && Array.isArray(sc.hits)) {
              hitIds = sc.hits.map((h) => h.id).filter(Boolean)
            }
          }
        }

        const serviceMs = hasServerStageInstrumentation && typeof stageDiag?.serviceMs === 'number'
          ? Number(stageDiag.serviceMs.toFixed(3))
          : null
        const queueMs = hasServerStageInstrumentation && typeof stageDiag?.queueMs === 'number'
          ? Number(stageDiag.queueMs.toFixed(3))
          : null
        const serializationMs = hasServerStageInstrumentation && typeof stageDiag?.serializationMs === 'number'
          ? Number(stageDiag.serializationMs.toFixed(3))
          : null
        const eventLoopLagMs = hasServerStageInstrumentation && typeof stageDiag?.eventLoopLagMs === 'number'
          ? Number(stageDiag.eventLoopLagMs.toFixed(3))
          : null

        samples[index] = {
          queryId: req.queryId,
          independentId: req.independentId ?? req.queryId,
          clientElapsedMs: err ? null : Number(res.elapsedMs.toFixed(3)),
          queueMs,
          serviceMs,
          serializationMs,
          eventLoopLagMs,
          uninstrumentedReason: hasServerStageInstrumentation && serviceMs !== null ? null : uninstrumentedReason,
          error: err,
          hitIds,
          acceptedIds: Array.isArray(verification?.acceptedIds) ? verification.acceptedIds : [],
          verification,
        }
      }
    }

    const workers = Array.from({ length: Math.max(1, Math.min(concurrency, Math.max(1, requests.length))) }, () => workerLoop())
    await Promise.all(workers)
    const steadyStateWallMs = Number((performance.now() - steadyStart).toFixed(3))
    sampleOnce()

    clearInterval(sampler)
    try { child.stdin.end() } catch {}
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
    }, 1500)
    await exitPromise
    clearTimeout(killTimer)
    rl.close()

    return {
      startupMs,
      steadyStateWallMs,
      serverInfo,
      stderrBytes,
      stderrTail,
      sampledRssMib,
      sampleIntervalMs,
      osVmHwmMib: latestHwmMib,
      resourceAborted,
      samples,
    }
  } finally {
    clearInterval(sampler)
    try { rl.close() } catch {}
    if (child.exitCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
  }
}
