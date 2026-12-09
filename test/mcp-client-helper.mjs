import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { DEFAULT_REGISTER_PATH, createMcpStdioClient, inspectMcpTools, runMcpBatch } from './helpers/mcp-client.mjs'

let tempDir
let mockServerPath

const MOCK_SERVER = `
import { createInterface } from 'node:readline'

if (process.argv.includes('--bad-flag')) {
  process.stderr.write('mock-mcp: unknown option --bad-flag\\n')
  process.exit(2)
}
const showExtra = process.argv.includes('--all-tools')
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')

createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  if (!line.trim()) return
  const { id, method, params = {} } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') {
    if (process.argv.includes('--silent-initialize')) return
    const reply = {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-memex', version: '0.68.0-mock' },
        instructions: 'Mock MCP instructions',
      },
    }
    if (process.argv.includes('--slow-initialize')) return setTimeout(() => send(reply), 200)
    return send(reply)
  }
  if (method === 'tools/list') {
    const tools = [{ name: 'echo_json' }, ...(showExtra ? [{ name: 'structured_env' }] : [])]
    return send({ jsonrpc: '2.0', id, result: { tools } })
  }
  if (method === 'tools/call') {
    const { name, arguments: args = {} } = params
    if (name === 'echo_json') {
      return setTimeout(() => {
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify({ tag: args.tag, reqId: id }) }] } })
      }, Number(args.delayMs ?? 0))
    }
    if (name === 'structured_env') {
      return send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: 'ok' }], structuredContent: { nodeOptions: process.env.NODE_OPTIONS ?? '' } },
      })
    }
    if (name === 'crash_mid_flight') {
      process.stderr.write('X'.repeat(10240) + '\\nFATAL_WAL_CRASH: simulated exit(1) before reply\\n')
      process.exit(1)
    }
    if (name === 'hang_forever') {
      setInterval(() => {}, 10000)
      return
    }
    return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Error: unknown tool' }], isError: true } })
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } })
})
`

before(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'memex-mcp-helper-'))
  mockServerPath = join(tempDir, 'mock-server.mjs')
  writeFileSync(mockServerPath, MOCK_SERVER, 'utf8')
})

after(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
})

test('initialize, listTools, callTool/callToolJson, and NODE_OPTIONS loader deduplication', async () => {
  const client = await createMcpStdioClient({
    serverEntry: mockServerPath,
    args: ['--all-tools'],
    env: { ...process.env, NODE_OPTIONS: `--max-old-space-size=2048 --import=${DEFAULT_REGISTER_PATH}` },
    useTestLoader: true,
  })
  try {
    assert.equal(client.serverVersion, '0.68.0-mock')
    assert.deepEqual((await client.listTools()).map((t) => t.name), ['echo_json', 'structured_env'])
    assert.equal((await client.callToolJson('echo_json', { tag: 'alpha' })).tag, 'alpha')
    const { nodeOptions } = await client.callToolJson('structured_env', {})
    assert.equal(nodeOptions.split(DEFAULT_REGISTER_PATH).length - 1, 1)
    assert.equal((await client.callTool('missing', {})).isError, true)
    await assert.rejects(() => client.callToolJson('missing', {}), /returned error/)
  } finally {
    await Promise.all([client.close(), client.close()])
  }

  const rawClient = await createMcpStdioClient({
    serverEntry: mockServerPath,
    env: { PATH: process.env.PATH },
    useTestLoader: false,
  })
  try {
    assert.equal((await rawClient.callToolJson('structured_env', {})).nodeOptions, '')
  } finally {
    await rawClient.close()
  }
})

test('out-of-order concurrent JSON-RPC responses match their exact request ids', async () => {
  const client = await createMcpStdioClient({ serverEntry: mockServerPath, useTestLoader: false })
  try {
    const [slow, fast] = await Promise.all([
      client.callToolJson('echo_json', { tag: 'slow-first', delayMs: 70 }),
      client.callToolJson('echo_json', { tag: 'fast-second', delayMs: 5 }),
    ])
    assert.equal(slow.tag, 'slow-first')
    assert.equal(fast.tag, 'fast-second')
    assert.ok(slow.reqId < fast.reqId)
  } finally {
    await client.close()
  }
})

test('premature child process.exit(1) rejects pending rpc() immediately with 8KB-capped stderr and safe close()', async () => {
  await assert.rejects(
    () => createMcpStdioClient({ serverEntry: mockServerPath, args: ['--bad-flag'], useTestLoader: false }),
    (err) => err.exitCode === 2 && /unknown option --bad-flag/.test(err.message),
  )

  const client = await createMcpStdioClient({ serverEntry: mockServerPath, useTestLoader: false, requestTimeoutMs: 15000 })
  const t0 = performance.now()
  const stranded = client.callToolJson('echo_json', { tag: 'stranded', delayMs: 5000 })
  const crash = client.rpc('tools/call', { name: 'crash_mid_flight', arguments: {} })

  for (const pending of [stranded, crash]) {
    await assert.rejects(pending, (err) => {
      assert.equal(err.exitCode, 1)
      assert.match(err.message, /FATAL_WAL_CRASH: simulated exit\(1\) before reply/)
      assert.ok(Buffer.byteLength(err.stderr, 'utf8') <= 8192)
      return true
    })
  }
  assert.ok(performance.now() - t0 < 1500)
  await assert.rejects(() => client.listTools(), /exited prematurely/)
  await client.close()
})

test('requestTimeoutMs aborts hung calls and inspectMcpTools / runMcpBatch work end-to-end', async () => {
  const client = await createMcpStdioClient({
    serverEntry: mockServerPath,
    args: ['--slow-initialize'],
    useTestLoader: false,
    requestTimeoutMs: 80,
  })
  try {
    assert.equal(client.serverVersion, '0.68.0-mock')
    await assert.rejects(() => client.callTool('hang_forever', {}), (err) => {
      assert.equal(err.code, 'ETIMEDOUT')
      assert.match(err.message, /MCP request "tools\/call" \(id=1\) timed out after 80ms/)
      return true
    })
  } finally {
    await client.close({ killGraceMs: 50 })
  }

  const info = await inspectMcpTools(['--all-tools'], { serverEntry: mockServerPath, useTestLoader: false })
  assert.equal(info.serverVersion, '0.68.0-mock')
  assert.deepEqual(info.toolNames, ['echo_json', 'structured_env'])
  assert.equal(info.instructions, 'Mock MCP instructions')

  const [listRes, callRes] = await runMcpBatch(
    ['--all-tools'],
    [
      { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo_json', arguments: { tag: 'batch' } } },
    ],
    { serverEntry: mockServerPath, useTestLoader: false },
  )
  assert.equal(listRes.result.tools.length, 2)
  assert.equal(JSON.parse(callRes.result.content[0].text).tag, 'batch')
})

test('initializeTimeoutMs bounds a silent handshake independently of the regular RPC deadline', async () => {
  await assert.rejects(
    () => createMcpStdioClient({
      serverEntry: mockServerPath,
      args: ['--silent-initialize'],
      useTestLoader: false,
      initializeTimeoutMs: 80,
      requestTimeoutMs: 15000,
    }),
    (err) => {
      assert.equal(err.code, 'ETIMEDOUT')
      assert.match(err.message, /MCP request "initialize" \(id=0\) timed out after 80ms/)
      return true
    },
  )
})
