import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgentMemory } from '@qiuxu/memex-core/engine'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REGISTER = join(REPO_ROOT, 'test/register.mjs')
const CLAUDE_CLI = join(REPO_ROOT, 'packages/memex-claude/bin/cli.mjs')
const CODEX_CLI = join(REPO_ROOT, 'packages/memex-codex/bin/cli.mjs')
const MCP_SERVER = join(REPO_ROOT, 'packages/memex-mcp/bin/server.mjs')

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `memex-${prefix}-`))
}

function runCli(cliPath, args, { input = '', env = {} } = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: REPO_ROOT,
    input,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, NODE_OPTIONS: `--import=${REGISTER}`, ...env },
  })
}

async function mcpSessionCall(serverArgs, requests) {
  const child = spawn(process.execPath, [MCP_SERVER, ...serverArgs], {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, NODE_OPTIONS: `--import=${REGISTER}` },
  })
  const rl = createInterface({ input: child.stdout })
  const replies = new Map()
  const waiters = new Map()
  rl.on('line', (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line)
    if (msg.id !== undefined) {
      replies.set(msg.id, msg)
      waiters.get(msg.id)?.(msg)
    }
  })
  const wait = (id) => (replies.has(id) ? Promise.resolve(replies.get(id)) : new Promise((r) => waiters.set(id, r)))
  try {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'w1-test', version: '1.0' } } })}\n`)
    await wait(0)
    const results = []
    for (const req of requests) {
      child.stdin.write(`${JSON.stringify(req)}\n`)
      results.push(await wait(req.id))
    }
    return results
  } finally {
    try { child.stdin.end() } catch {}
    await new Promise((r) => child.once('exit', r))
    rl.close()
  }
}

test('W1-1/2/3: single-session Claude PreCompact bridges unambiguously to separate MCP child process and materializes budgeted continuity window', async () => {
  const dir = makeTempDir('w1-claude-bridge')
  const project = join(dir, 'project')
  const memoryRoot = join(dir, 'memory')
  mkdirSync(project, { recursive: true })
  try {
    const transcriptPath = join(project, 'claude-epoch1.jsonl')
    const jsonlLines = [
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: '必须保持 Node >=24 零新增第三方运行时依赖。\n不要使用 Redis 或外部向量库。',
        },
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Next step: 先跑离线回归套件确认基线。' },
            { type: 'tool_use', id: 'call_test_1', name: 'Bash', input: { command: 'npm test' } },
            { type: 'image', source: { type: 'base64', data: 'iVBORw0KGgo=' } },
          ],
        },
      }),
      '{ malformed-jsonl-line-should-be-flagged-not-silently-dropped',
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_test_1', content: '197 passed, 0 fail (exit code: 0)' },
          ],
        },
      }),
    ]
    writeFileSync(transcriptPath, jsonlLines.join('\n'))

    const preCompact = runCli(
      CLAUDE_CLI,
      ['hook', 'PreCompact', '--root', memoryRoot, '--project', project, '--levels', 'l2,l3'],
      {
        input: JSON.stringify({
          session_id: 'claude-live-sess-01',
          cwd: project,
          transcript_path: transcriptPath,
          trigger: 'auto',
        }),
      },
    )
    assert.equal(preCompact.status, 0, preCompact.stderr)
    assert.equal(preCompact.stdout.trim(), '')

    // Separate MCP child process WITHOUT --session or MEMEX_SESSION!
    const [toolsReply, matReply] = await mcpSessionCall(
      ['--root', memoryRoot, '--cwd', project, '--agent', 'claude-code', '--levels', 'l2,l3', '--context-tools'],
      [
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'memory_materialize',
            arguments: {
              query: 'Node >=24 约束与测试回执',
              budgetTokens: 1800,
            },
          },
        },
      ],
    )

    const toolNames = toolsReply.result.tools.map((t) => t.name)
    assert.deepEqual(
      toolNames,
      ['memory_search', 'memory_open', 'memory_write', 'memory_set_status', 'memory_materialize', 'memory_sync'],
    )

    assert.ok(!matReply.result.isError, matReply.result.content?.[0]?.text)
    const sc = matReply.result.structuredContent
    assert.equal(sc.sessionId, 'claude-live-sess-01', 'single active Claude session must bridge L2 automatically')
    assert.ok(sc.usedTokens <= 1800, `usedTokens ${sc.usedTokens} must obey budgetTokens 1800`)
    assert.ok(sc.compactionOmissions.length >= 1, 'malformed JSONL + binary image block must surface in compactionOmissions')
    const totalGaps = sc.compactionOmissions.reduce((n, g) => n + g.unarchivedCount, 0)
    assert.equal(totalGaps, 2, 'both binary image block and malformed line must be accounted for explicitly')

    const text = matReply.result.content[0].text
    assert.match(text, /零新增第三方运行时依赖/)
    assert.match(text, /不要使用 Redis/)
    assert.match(text, /197 passed/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('W1-1: concurrent 2-session workspace refuses ambiguous L2 bridge (zero cross-session leak) and resumes after SessionEnd', async () => {
  const dir = makeTempDir('w1-concurrent-guard')
  const project = join(dir, 'project')
  const memoryRoot = join(dir, 'memory')
  mkdirSync(project, { recursive: true })
  try {
    const tA = join(project, 'sess-a.jsonl')
    writeFileSync(tA, JSON.stringify({ type: 'user', message: { role: 'user', content: '必须保留 SECRET_ALPHA_TOKEN_991 仅在会话 A' } }))

    assert.equal(
      runCli(CLAUDE_CLI, ['hook', 'PreCompact', '--root', memoryRoot, '--project', project, '--levels', 'l2,l3'], {
        input: JSON.stringify({ session_id: 'sess-A', cwd: project, transcript_path: tA }),
      }).status,
      0,
    )

    // Start concurrent sess-B in the same project workspace
    assert.equal(
      runCli(CLAUDE_CLI, ['hook', 'SessionStart', '--root', memoryRoot, '--project', project, '--levels', 'l2,l3'], {
        input: JSON.stringify({ session_id: 'sess-B', cwd: project }),
      }).status,
      0,
    )

    // While both sess-A and sess-B are active, MCP without --session MUST NOT read sess-A's private L2!
    const [ambiguousSearch, ambiguousMat] = await mcpSessionCall(
      ['--root', memoryRoot, '--cwd', project, '--agent', 'claude-code', '--levels', 'l2,l3', '--context-tools'],
      [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_search', arguments: { query: 'SECRET_ALPHA_TOKEN_991' } } },
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory_materialize', arguments: { query: 'SECRET_ALPHA_TOKEN_991', budgetTokens: 1200 } } },
      ],
    )
    assert.doesNotMatch(ambiguousSearch.result.content[0].text, /SECRET_ALPHA_TOKEN_991/)
    assert.notEqual(ambiguousMat.result.structuredContent.sessionId, 'sess-A')
    assert.doesNotMatch(ambiguousMat.result.content[0].text, /SECRET_ALPHA_TOKEN_991/)

    // End sess-B -> sess-A becomes unambiguous again!
    assert.equal(
      runCli(CLAUDE_CLI, ['hook', 'SessionEnd', '--root', memoryRoot, '--project', project, '--levels', 'l2,l3'], {
        input: JSON.stringify({ session_id: 'sess-B', cwd: project }),
      }).status,
      0,
    )

    const [resumedMat] = await mcpSessionCall(
      ['--root', memoryRoot, '--cwd', project, '--agent', 'claude-code', '--levels', 'l2,l3', '--context-tools'],
      [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_materialize', arguments: { query: 'SECRET_ALPHA_TOKEN_991', budgetTokens: 1200 } } },
      ],
    )
    assert.equal(resumedMat.result.structuredContent.sessionId, 'sess-A')
    assert.match(resumedMat.result.content[0].text, /SECRET_ALPHA_TOKEN_991/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('W1-2/3: memex-codex checkpoint archives rollout JSONL into canonical events and adapters preserve --[no-]context-tools', async () => {
  const dir = makeTempDir('w1-codex-checkpoint')
  const project = join(dir, 'project')
  const memoryRoot = join(dir, 'memory')
  const codexHome = join(dir, 'codex-home')
  mkdirSync(project, { recursive: true })
  try {
    const rolloutPath = join(project, 'rollout-01.jsonl')
    const rolloutLines = [
      JSON.stringify({ role: 'user', content: '必须保持 SQLite WAL 事务一致性。\n禁止绕过 R0 台账校验。' }),
      JSON.stringify({ type: 'function_call', call_id: 'fc_91', name: 'exec_command', arguments: { cmd: 'python3 scripts/test-r0-register.py' } }),
      JSON.stringify({ type: 'function_call_output', call_id: 'fc_91', output: 'OK (exit=0)' }),
    ]
    writeFileSync(rolloutPath, rolloutLines.join('\n'))

    const cp = runCli(CODEX_CLI, [
      'checkpoint',
      '--root', memoryRoot,
      '--project', project,
      '--session', 'codex-sess-77',
      '--transcript', rolloutPath,
    ])
    assert.equal(cp.status, 0, cp.stderr)
    const receipt = JSON.parse(cp.stdout)
    assert.equal(receipt.boundary.capturedEventsCount, 3)
    assert.equal(receipt.boundary.unarchivedCount, 0)
    assert.equal(receipt.extractedCounts.constraints, 1)
    assert.equal(receipt.extractedCounts.rejectedOptions, 1)
    assert.equal(receipt.extractedCounts.verifiedReceipts, 1)

    const engine = new AgentMemory({ root: memoryRoot, cwd: project, sessionId: 'codex-sess-77', levels: ['l2', 'l3'] })
    try {
      const events = engine.store.listContextEvents(receipt.archiveRecordId)
      assert.equal(events.length, 3)
      const mat = engine.materializeContext({ query: 'SQLite WAL R0 台账', budgetTokens: 1200 })
      assert.match(mat.text, /SQLite WAL/)
      assert.match(mat.text, /禁止绕过 R0 台账校验/)
    } finally {
      engine.close()
    }

    // Verify --[no-]context-tools persistence on both Claude and Codex adapters
    assert.equal(
      runCli(CLAUDE_CLI, ['init', '--project', project, '--root', memoryRoot, '--context-tools']).status,
      0,
    )
    let mcpJson = JSON.parse(readFileSync(join(project, '.mcp.json'), 'utf8'))
    assert.ok(mcpJson.mcpServers.memex.args.includes('--context-tools'))
    // Re-run without specifying -> preserved
    assert.equal(
      runCli(CLAUDE_CLI, ['init', '--project', project, '--root', memoryRoot]).status,
      0,
    )
    mcpJson = JSON.parse(readFileSync(join(project, '.mcp.json'), 'utf8'))
    assert.ok(mcpJson.mcpServers.memex.args.includes('--context-tools'))
    // Disable explicitly
    assert.equal(
      runCli(CLAUDE_CLI, ['init', '--project', project, '--root', memoryRoot, '--no-context-tools']).status,
      0,
    )
    mcpJson = JSON.parse(readFileSync(join(project, '.mcp.json'), 'utf8'))
    assert.ok(!mcpJson.mcpServers.memex.args.includes('--context-tools'))

    assert.equal(
      runCli(CODEX_CLI, ['init', '--project', project, '--root', memoryRoot, '--write-config', '--context-tools'], { env: { CODEX_HOME: codexHome } }).status,
      0,
    )
    assert.match(readFileSync(join(codexHome, 'config.toml'), 'utf8'), /"--context-tools"/)
    assert.equal(
      runCli(CODEX_CLI, ['init', '--project', project, '--root', memoryRoot, '--write-config', '--no-context-tools'], { env: { CODEX_HOME: codexHome } }).status,
      0,
    )
    assert.doesNotMatch(readFileSync(join(codexHome, 'config.toml'), 'utf8'), /"--context-tools"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
