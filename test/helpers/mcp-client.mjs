import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
export const DEFAULT_SERVER_ENTRY = join(REPO_ROOT, 'packages/memex-mcp/bin/server.mjs')
export const DEFAULT_REGISTER_PATH = join(REPO_ROOT, 'test/register.mjs')

const MAX_STDERR_BYTES = 8192
const PROTOCOL_VERSION = '2024-11-05'

function buildChildEnv(env, useTestLoader, registerPath) {
  if (!useTestLoader) return env
  const nextEnv = { ...(env ?? process.env) }
  const existing = typeof nextEnv.NODE_OPTIONS === 'string' ? nextEnv.NODE_OPTIONS.trim() : ''
  const registerUrl = pathToFileURL(registerPath).href
  if (!existing.includes(registerPath) && !existing.includes(registerUrl)) {
    const token = /\s/.test(registerPath) ? `--import="${registerPath}"` : `--import=${registerPath}`
    nextEnv.NODE_OPTIONS = existing.length > 0 ? `${existing} ${token}` : token
  }
  return nextEnv
}

export async function createMcpStdioClient({
  serverEntry = DEFAULT_SERVER_ENTRY,
  args = [],
  cwd = REPO_ROOT,
  env,
  useTestLoader = true,
  clientName = 'memex-test',
  clientVersion = '1.0.0',
  autoInitialize = true,
  // Automatic initialization includes child startup, independently of RPC deadlines.
  initializeTimeoutMs = 15000,
  requestTimeoutMs = 15000,
} = {}) {
  const child = spawn(process.execPath, [serverEntry, ...args], {
    cwd,
    env: buildChildEnv(env, useTestLoader, DEFAULT_REGISTER_PATH),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdin.on('error', () => {})

  let stderrBuf = Buffer.alloc(0)
  child.stderr.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
    if (buf.length >= MAX_STDERR_BYTES) {
      stderrBuf = Buffer.from(buf.subarray(buf.length - MAX_STDERR_BYTES))
      return
    }
    const keep = Math.max(0, stderrBuf.length + buf.length - MAX_STDERR_BYTES)
    stderrBuf = Buffer.concat([stderrBuf.subarray(keep), buf])
  })

  const getStderr = () => {
    if (stderrBuf.length === 0) return ''
    let i = 0
    while (i < stderrBuf.length && i < 3 && (stderrBuf[i] & 0xc0) === 0x80) i += 1
    return stderrBuf.subarray(i).toString('utf8').trim()
  }
  const stderrSuffix = () => {
    const tail = getStderr()
    return tail ? ` | stderr: ${tail}` : ''
  }

  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const unclaimed = new Map()
  const waiters = new Map()
  let nextId = 1
  let initResult = null
  let exited = false
  let exitCode = null
  let exitSignal = null
  let fatalError = null

  const buildExitError = (method, id) => {
    if (fatalError !== null) return fatalError
    const ctx = method !== undefined ? ` while awaiting "${method}" (id=${String(id)})` : ''
    const err = new Error(
      `MCP server exited prematurely (code=${String(exitCode)}, signal=${String(exitSignal)})${ctx}${stderrSuffix()}`,
    )
    err.exitCode = exitCode
    err.exitSignal = exitSignal
    err.stderr = getStderr()
    return err
  }

  const rejectAllWaiters = (makeErr) => {
    for (const [id, w] of waiters.entries()) {
      waiters.delete(id)
      if (w.timer !== null) clearTimeout(w.timer)
      w.reject(typeof makeErr === 'function' ? makeErr(w) : makeErr)
    }
  }

  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg
    try {
      msg = JSON.parse(trimmed)
    } catch (e) {
      fatalError = new Error(`Invalid JSON-RPC stdout: ${trimmed.slice(0, 200)} (${e.message})${stderrSuffix()}`)
      rejectAllWaiters(fatalError)
      return
    }
    if (msg && msg.id !== undefined && msg.id !== null) {
      const w = waiters.get(msg.id)
      if (w !== undefined) {
        waiters.delete(msg.id)
        if (w.timer !== null) clearTimeout(w.timer)
        w.resolve(msg)
      } else {
        unclaimed.set(msg.id, msg)
      }
    }
  })

  const rlClosed = new Promise((r) => rl.once('close', r))
  const childClosed = new Promise((r) => {
    child.once('error', (err) => { fatalError = err; rl.close(); r() })
    child.once('close', (code, signal) => { exitCode = code; exitSignal = signal; r() })
  })
  const exitPromise = Promise.all([childClosed, rlClosed]).then(() => {
    exited = true
    rejectAllWaiters((w) => buildExitError(w.method, w.id))
  })

  function sendRawRequest(request, timeoutMs = requestTimeoutMs) {
    const { id, method } = request
    if (fatalError !== null) return Promise.reject(fatalError)
    if (exited) return Promise.reject(buildExitError(method, id))
    if (unclaimed.has(id)) {
      const reply = unclaimed.get(id)
      unclaimed.delete(id)
      return Promise.resolve(reply)
    }
    if (waiters.has(id)) return Promise.reject(new Error(`Duplicate in-flight JSON-RPC id: ${String(id)}`))

    return new Promise((resolveReq, rejectReq) => {
      let timer = null
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          waiters.delete(id)
          const err = new Error(`MCP request "${method}" (id=${String(id)}) timed out after ${timeoutMs}ms${stderrSuffix()}`)
          err.code = 'ETIMEDOUT'
          err.stderr = getStderr()
          rejectReq(err)
        }, timeoutMs)
      }
      waiters.set(id, { id, method, timer, resolve: resolveReq, reject: rejectReq })
      try {
        child.stdin.write(`${JSON.stringify(request)}\n`)
      } catch (writeErr) {
        waiters.delete(id)
        if (timer !== null) clearTimeout(timer)
        rejectReq(exited ? buildExitError(method, id) : writeErr)
      }
    })
  }

  function notify(method, params = {}) {
    if (!exited && fatalError === null) {
      try { child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`) } catch {}
    }
  }

  async function rpc(method, params = {}) {
    const msg = await sendRawRequest({ jsonrpc: '2.0', id: nextId++, method, params })
    if (method === 'initialize' && msg?.result && initResult === null) initResult = msg.result
    return msg
  }

  async function listTools() {
    const msg = await rpc('tools/list', {})
    if (msg.error) throw new Error(`MCP tools/list failed (${msg.error.code}): ${msg.error.message}${stderrSuffix()}`)
    return msg.result?.tools ?? []
  }

  async function callTool(name, toolArgs = {}) {
    const msg = await rpc('tools/call', { name, arguments: toolArgs })
    if (msg.error) throw new Error(`MCP tools/call "${name}" failed (${msg.error.code}): ${msg.error.message}${stderrSuffix()}`)
    return msg.result
  }

  async function callToolJson(name, toolArgs = {}) {
    const result = await callTool(name, toolArgs)
    if (result?.isError) {
      const text = result.content?.find((c) => c.type === 'text')?.text ?? 'Unknown MCP tool error'
      const err = new Error(`MCP tool "${name}" returned error: ${text}`)
      err.toolResult = result
      throw err
    }
    if (result?.structuredContent !== undefined) return result.structuredContent
    const textBlock = result?.content?.find((c) => c.type === 'text')
    if (typeof textBlock?.text !== 'string') throw new Error(`MCP tool "${name}" returned no JSON payload`)
    return JSON.parse(textBlock.text)
  }

  let closePromise = null
  function close({ killGraceMs = 1500 } = {}) {
    if (closePromise !== null) return closePromise
    closePromise = (async () => {
      try { if (!child.stdin.destroyed) child.stdin.end() } catch {}
      if (!exited && child.exitCode === null && child.signalCode === null) {
        let hardTimer = null
        const softTimer = setTimeout(() => {
          if (!exited && child.exitCode === null && child.signalCode === null) {
            try { child.kill('SIGTERM') } catch {}
            hardTimer = setTimeout(() => {
              if (!exited && child.exitCode === null && child.signalCode === null) {
                try { child.kill('SIGKILL') } catch {}
              }
            }, 500)
            hardTimer.unref?.()
          }
        }, killGraceMs)
        softTimer.unref?.()
        try { await exitPromise } finally {
          clearTimeout(softTimer)
          if (hardTimer !== null) clearTimeout(hardTimer)
        }
      } else {
        await exitPromise
      }
      rl.close()
    })()
    return closePromise
  }

  if (autoInitialize) {
    try {
      const initMsg = await sendRawRequest({
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: clientName, version: clientVersion } },
      }, initializeTimeoutMs)
      if (initMsg.error) throw new Error(`MCP initialize failed (${initMsg.error.code}): ${initMsg.error.message}${stderrSuffix()}`)
      initResult = initMsg.result ?? null
    } catch (err) {
      await close()
      throw err
    }
  }

  return {
    get pid() { return child.pid ?? null },
    get initResult() { return initResult },
    get serverVersion() { return initResult?.serverInfo?.version ?? null },
    rpc,
    notify,
    sendRawRequest,
    listTools,
    callTool,
    callToolJson,
    getStderr,
    close,
  }
}

export async function inspectMcpTools(extraArgs = [], options = {}) {
  const args = [...(options.args ?? []), ...extraArgs]
  const client = await createMcpStdioClient({ ...options, args, autoInitialize: true })
  try {
    const tools = await client.listTools()
    return {
      serverVersion: client.serverVersion,
      tools,
      toolNames: tools.map((t) => t.name),
      instructions: client.initResult?.instructions ?? '',
    }
  } finally {
    await client.close()
  }
}

export async function runMcpBatch(serverArgs = [], requests = [], options = {}) {
  const args = [...(options.args ?? []), ...serverArgs]
  const client = await createMcpStdioClient({ ...options, args, autoInitialize: true })
  try {
    const replies = []
    for (const req of requests) {
      if (req.id === undefined && String(req.method ?? '').startsWith('notifications/')) {
        client.notify(req.method, req.params ?? {})
        continue
      }
      replies.push(req.id !== undefined ? await client.sendRawRequest({ jsonrpc: '2.0', ...req }) : await client.rpc(req.method, req.params ?? {}))
    }
    return replies
  } finally {
    await client.close()
  }
}
