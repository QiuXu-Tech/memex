import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AgentMemory } from '@qiuxu/memex-core/engine'
import { DEFAULT_REGISTER_PATH as REGISTER, REPO_ROOT, runMcpBatch } from './helpers/mcp-client.mjs'

const CLAUDE_CLI = join(REPO_ROOT, 'packages/memex-claude/bin/cli.mjs')
const CODEX_CLI = join(REPO_ROOT, 'packages/memex-codex/bin/cli.mjs')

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

const mcpSessionCall = (serverArgs, requests) => runMcpBatch(serverArgs, requests, { clientName: 'w1-test', clientVersion: '1.0' })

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
          content: '必须保持 RULE_DEP_1 旧部署模式。\n取消约束 RULE_DEP_1。\n交接记录编号 OBS_723。\n必须保持 Node >=24 零新增第三方运行时依赖。\n不要使用 Redis 或外部向量库。',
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
    assert.doesNotMatch(text, /旧部署模式/)
    assert.match(text, /交接记录编号 OBS_723/)
    const engine = new AgentMemory({ root: memoryRoot, cwd: project, sessionId: sc.sessionId, levels: ['l2'] })
    try {
      const raw = engine.store.list(engine.visibilityFilter()).find(card => card.provenance?.source === 'claude-precompact')
      assert.equal(engine.store.get(raw.id, engine.visibilityFilter()).body, jsonlLines.join('\n'))
      const [opened] = await mcpSessionCall(
        ['--root', memoryRoot, '--cwd', project, '--session', sc.sessionId, '--levels', 'l2,l3'],
        [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_open', arguments: { id: raw.id } } }],
      )
      assert.ok(opened.result && !opened.result.isError)
      assert.ok(opened.result.content[0].text.includes(jsonlLines.join('\n')))
    } finally {
      engine.close()
    }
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

test('same-compaction constraint changes preserve exact targets and later requirements in MCP context', async () => {
  const dir = makeTempDir('w52-constraint-order')
  const project = join(dir, 'project')
  const memoryRoot = join(dir, 'memory')
  const session = 'constraint-order'
  const budgetTokens = 1600
  mkdirSync(project)
  try {
    const rolloutPath = join(project, 'rollout.jsonl')
    const dropped = '必须保留 RULE_API_1 旧上传协议。'
    const neighbor = '必须保留 RULE_API_10 独立分页协议。'
    const previous = '必须保留 RULE_API_2 旧超时配置。'
    const reinstated = '必须保留 RULE_API_2 新超时配置。'
    const turns = [
      [dropped, neighbor, previous].join('\n'),
      ['撤销约束 RULE_API_1。', '撤销约束 RULE_API_2。', reinstated].join('\n'),
    ]
    writeFileSync(rolloutPath, turns.map(content => JSON.stringify({ role: 'user', content })).join('\n'))

    const checkpoint = runCli(CODEX_CLI, [
      'checkpoint', '--root', memoryRoot, '--project', project, '--session', session, '--transcript', rolloutPath,
    ])
    assert.ifError(checkpoint.error)
    assert.equal(checkpoint.status, 0, checkpoint.stderr)
    const receipt = JSON.parse(checkpoint.stdout)
    assert.equal(receipt.boundary.capturedEventsCount, turns.length)
    assert.equal(receipt.boundary.unarchivedCount, 0)

    const [reply] = await mcpSessionCall(
      ['--root', memoryRoot, '--cwd', project, '--session', session, '--levels', 'l2,l3', '--context-tools'],
      [{ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_materialize', arguments: { budgetTokens } } }],
    )
    assert.ok(reply.result && !reply.result.isError, JSON.stringify(reply))
    const { sessionId, usedTokens } = reply.result.structuredContent
    assert.equal(sessionId, session)
    assert.ok(usedTokens > 0 && usedTokens <= budgetTokens, `usedTokens: ${usedTokens}`)
    const text = reply.result.content[0].text
    assert.deepEqual({
      withdrawnRequirementPresent: text.includes(dropped),
      adjacentIdentifierPresent: text.includes(neighbor),
      oldWordingPresent: text.includes(previous),
      reinstatedWordingPresent: text.includes(reinstated),
    }, {
      withdrawnRequirementPresent: false,
      adjacentIdentifierPresent: true,
      oldWordingPresent: false,
      reinstatedWordingPresent: true,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a named withdrawal retains neighboring rules and supports epoch-only legacy metadata', () => {
  const dir = makeTempDir('constraint-legacy')
  const engine = new AgentMemory({ root: join(dir, 'store'), cwd: dir, sessionId: 'rules', levels: ['l2'] })
  try {
    const original = 'Must keep RULE_API_1 secure.'
    const neighbor = 'Must keep RULE_API_10 secure.'
    const { archiveRecordId } = engine.captureCompaction({ rawTranscript: `User: ${original}\n${neighbor}` })
    engine.captureCompaction({ rawTranscript: 'User: Please drop constraint RULE_API_1: keep the latest.' })
    const pinned = engine.store.list({ ...engine.visibilityFilter(), status: 'pinned' })
    const ledger = pinned.find(card => card.provenance?.rollingLedger === 'constraints')
    assert.deepEqual(ledger.provenance.rollingItems.map(item => item.text), [neighbor])
    // Older records know the epoch, but have no reliable position within it.
    engine.store.database().prepare(`
      UPDATE records SET provenance_json = json_remove(provenance_json,
        '$.retractedSpecs[0].transcriptLine', '$.retractedSpecs[0].archiveRecordId')
      WHERE id = ?
    `).run(ledger.id)
    for (const includeCanonicalEvents of [true, false]) {
      const { text } = engine.materializeContext({ budgetTokens: 1600, includeCanonicalEvents })
      assert.equal(text.includes(original), false)
      assert.equal(text.includes(neighbor), true)
    }
    assert.equal(engine.store.listContextEvents(archiveRecordId)[0].content, original + '\n' + neighbor)
  } finally {
    engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('withdrawing one clause preserves a separate requirement on the same line', () => {
  const dir = makeTempDir('constraint-neighbor')
  const engine = new AgentMemory({ root: join(dir, 'store'), cwd: dir, sessionId: 'clauses', levels: ['l2'] })
  try {
    const obsolete = '必须保留 RULE_API_1 旧接口。'
    const active = '必须保留 RULE_API_10 分页接口。'
    const observation = '分页测试已通过。'
    const { archiveRecordId } = engine.captureCompaction({ rawTranscript: 'User: ' + obsolete + active + observation })
    engine.captureCompaction({ rawTranscript: 'User: 取消约束 RULE_API_1。' })
    for (const includeCanonicalEvents of [true, false]) {
      const { text } = engine.materializeContext({ budgetTokens: 1600, includeCanonicalEvents })
      assert.equal(text.includes(obsolete), false)
      assert.equal(text.includes(active), true)
      assert.equal(text.includes(observation), true)
    }
    const pinned = engine.store.list({ ...engine.visibilityFilter(), status: 'pinned' })
    const ledger = pinned.find(card => card.provenance?.rollingLedger === 'constraints')
    assert.deepEqual(ledger.provenance.rollingItems.map(item => item.text), [active])
    assert.equal(engine.store.listContextEvents(archiveRecordId)[0].content, obsolete + active + observation)
  } finally {
    engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('replaying the same compactionId is idempotent and rejects mismatched content', () => {
  const dir = makeTempDir('compaction-idempotent')
  const open = (sessionId) => new AgentMemory({ root: join(dir, 'store'), cwd: dir, sessionId, levels: ['l2'] })
  try {
    // 1. retry-earlier: replaying epoch 1 after epoch 2 retraction must NOT resurrect RULE_SYNC_2
    const earlier = open('retry-earlier')
    try {
      const addTurn = JSON.stringify({ type: 'user', message: { role: 'user', content: '必须保留 RULE_SYNC_2 初始约束。' } })
      const dropTurn = JSON.stringify({ type: 'user', message: { role: 'user', content: '取消约束 RULE_SYNC_2。' } })
      const first = earlier.captureCompaction({ rawTranscript: addTurn, compactionId: '1' })
      earlier.captureCompaction({ rawTranscript: dropTurn, compactionId: '2' })
      const replay = earlier.captureCompaction({ rawTranscript: addTurn, compactionId: '1' })
      assert.equal(replay.idempotentReplay, true)
      assert.equal(replay.archiveRecordId, first.archiveRecordId)
      assert.deepEqual(replay.derivedIds, [])
      for (const includeCanonicalEvents of [true, false]) {
        const { text } = earlier.materializeContext({ budgetTokens: 1600, includeCanonicalEvents })
        assert.equal(text.includes('RULE_SYNC_2 初始约束'), false)
      }
      assert.throws(
        () => earlier.captureCompaction({ rawTranscript: dropTurn, compactionId: '1' }),
        /different transcript content/,
      )
    } finally {
      earlier.close()
    }

    // 2. retry-drop: replaying epoch 2 retraction after epoch 3 reinstatement must preserve epoch 3
    const drop = open('retry-drop')
    try {
      const addTurn = JSON.stringify({ type: 'user', message: { role: 'user', content: '必须保留 RULE_SYNC_2 初始约束。' } })
      const dropTurn = JSON.stringify({ type: 'user', message: { role: 'user', content: '取消约束 RULE_SYNC_2。' } })
      const reinstateTurn = JSON.stringify({ type: 'user', message: { role: 'user', content: '必须保留 RULE_SYNC_2 新约束。' } })
      drop.captureCompaction({ rawTranscript: addTurn, compactionId: '1' })
      const second = drop.captureCompaction({ rawTranscript: dropTurn, compactionId: '2' })
      drop.captureCompaction({ rawTranscript: reinstateTurn, compactionId: '3' })
      const replay = drop.captureCompaction({ rawTranscript: dropTurn, compactionId: '2' })
      assert.equal(replay.idempotentReplay, true)
      assert.equal(replay.archiveRecordId, second.archiveRecordId)
      for (const includeCanonicalEvents of [true, false]) {
        const { text } = drop.materializeContext({ budgetTokens: 1600, includeCanonicalEvents })
        assert.equal(text.includes('RULE_SYNC_2 初始约束'), false)
        assert.equal(text.includes('RULE_SYNC_2 新约束'), true)
      }
    } finally {
      drop.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('comma-separated independent constraints isolate retraction without splitting modifier clauses', () => {
  const dir = makeTempDir('constraint-comma')
  const engine = new AgentMemory({ root: join(dir, 'store'), cwd: dir, sessionId: 'comma', levels: ['l2'] })
  try {
    const line = '必须保留 RULE_API_1 旧接口，必须保留 RULE_API_10 分页接口。'
    const modified = '必须保留 RULE_MOD_9，且兼容 Node >=24。'
    const { archiveRecordId } = engine.captureCompaction({ rawTranscript: `User: ${line}\n${modified}` })
    engine.captureCompaction({ rawTranscript: 'User: 取消约束 RULE_API_1。' })
    for (const includeCanonicalEvents of [true, false]) {
      const { text } = engine.materializeContext({ budgetTokens: 1600, includeCanonicalEvents })
      assert.equal(text.includes('RULE_API_1 旧接口'), false)
      assert.equal(text.includes('RULE_API_10 分页接口'), true)
      assert.equal(text.includes(modified), true)
    }
    const pinned = engine.store.list({ ...engine.visibilityFilter(), status: 'pinned' })
    const ledger = pinned.find(card => card.provenance?.rollingLedger === 'constraints')
    assert.deepEqual(ledger.provenance.rollingItems.map(item => item.text), [
      '必须保留 RULE_API_10 分页接口。',
      modified,
    ])
    assert.equal(engine.store.listContextEvents(archiveRecordId)[0].content, `${line}\n${modified}`)
  } finally {
    engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
