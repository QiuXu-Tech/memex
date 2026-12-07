import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const CLAUDE_CLI = join(REPO_ROOT, 'packages/memex-claude/bin/cli.mjs')
const CODEX_CLI = join(REPO_ROOT, 'packages/memex-codex/bin/cli.mjs')

function cleanEnv(homeDir, extra = {}) {
  fs.mkdirSync(homeDir, { recursive: true })
  return {
    HOME: homeDir,
    USERPROFILE: homeDir,
    CODEX_HOME: join(homeDir, '.codex'),
    PATH: process.env.PATH,
    TMPDIR: homeDir,
    LANG: 'C.UTF-8',
    npm_config_cache: join(homeDir, 'npm-cache'),
    npm_config_offline: 'true',
    npm_config_audit: 'false',
    npm_config_update_notifier: 'false',
    ...extra,
  }
}

function runCli(cliPath, args, cwd, env) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 20_000,
  })
}

function parseCodexMemexSection(tomlText) {
  const match = tomlText.match(/^\s*\[mcp_servers\.memex\]\s*$/m)
  assert.ok(match, `missing [mcp_servers.memex] in:\n${tomlText}`)
  const body = tomlText.split('[mcp_servers.memex]')[1].split(/\n\s*\[/)[0]
  const command = JSON.parse(body.match(/^\s*command\s*=\s*(.+)$/m)[1].trim())
  const args = JSON.parse(body.match(/^\s*args\s*=\s*(\[.+\])\s*$/m)[1].trim())
  return { command, args, body }
}

function startMcpFromConfig(config, cwd, env) {
  assert.equal(config.command, process.execPath)
  assert.ok(config.args.every((a) => !a.includes('test/register.mjs')), 'must not depend on test loader')
  const child = spawn(config.command, config.args, {
    cwd,
    env: { ...env, ...(config.env ?? {}) },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (d) => { stderr += d.toString('utf8') })
  const pending = new Map()
  let seq = 0
  const rl = createInterface({ input: child.stdout })
  rl.on('line', (line) => {
    const parsed = JSON.parse(line)
    const waiter = pending.get(parsed.id)
    if (waiter) {
      pending.delete(parsed.id)
      clearTimeout(waiter.timer)
      waiter.resolve(parsed)
    }
  })
  const exited = new Promise((r) => child.once('exit', r))
  child.on('exit', (code) => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(new Error(`MCP exited (${code}): ${stderr}`))
    }
    pending.clear()
  })
  return {
    async request(method, params = {}) {
      const id = ++seq
      const msg = await new Promise((resolveMsg, rejectMsg) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          rejectMsg(new Error(`MCP timeout (${method}): ${stderr}`))
        }, 10_000)
        pending.set(id, { resolve: resolveMsg, reject: rejectMsg, timer })
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      })
      assert.equal(msg.error, undefined, JSON.stringify(msg.error))
      return msg.result
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    },
    async close() {
      try { child.stdin.end() } catch {}
      const killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch {} }, 3000)
      try {
        assert.equal(await exited, 0, stderr)
      } finally {
        clearTimeout(killTimer)
        rl.close()
      }
    },
  }
}

test('T09: Claude and Codex adapters reject unknown CLI options and research ablation flags', () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'memex-adapter-flags-'))
  try {
    const env = cleanEnv(join(dir, 'home'))
    const project = join(dir, 'proj with spaces')
    fs.mkdirSync(project, { recursive: true })

    for (const badArgs of [
      ['init', '--project', project, '--unknown-flag'],
      ['init', '--project', project, '--allow-eval-modes'],
      ['init', '--project', project, '--verify-mode', 'c0_unverified'],
    ]) {
      const cRes = runCli(CLAUDE_CLI, badArgs, project, env)
      assert.notEqual(cRes.status, 0, `Claude init must fail on ${badArgs.join(' ')}`)
      assert.equal(fs.existsSync(join(project, '.mcp.json')), false)

      const xRes = runCli(CODEX_CLI, [...badArgs, '--write-config'], project, env)
      assert.notEqual(xRes.status, 0, `Codex init must fail on ${badArgs.join(' ')}`)
      assert.equal(fs.existsSync(join(env.CODEX_HOME, 'config.toml')), false)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('T09: Claude adapter supports --[no-]evidence-search/verify, preserves unspecified options, custom env/args, and rejects non-managed server', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'memex-claude-ev-'))
  try {
    const env = cleanEnv(join(dir, 'home'))
    const project = join(dir, 'claude project space')
    const store = join(dir, 'claude store space')
    fs.mkdirSync(project, { recursive: true })
    const mcpPath = join(project, '.mcp.json')

    // 1. Default init -> evidence flags off
    let res = runCli(CLAUDE_CLI, ['init', '--project', project, '--root', store, '--levels', 'l3'], project, env)
    assert.equal(res.status, 0, res.stderr)
    let cfg = JSON.parse(fs.readFileSync(mcpPath, 'utf8')).mcpServers.memex
    assert.ok(!cfg.args.includes('--evidence-search'))
    assert.ok(!cfg.args.includes('--evidence-verify'))

    // Inject custom env + extra valid --all-tools arg + unrelated server
    const fullMcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'))
    fullMcp.mcpServers.memex.env = { CUSTOM_USER_ENV: 'keep-me' }
    fullMcp.mcpServers.memex.args.push('--all-tools')
    fullMcp.mcpServers.other = { command: 'other-bin', args: ['--x'] }
    fs.writeFileSync(mcpPath, `${JSON.stringify(fullMcp, null, 2)}\n`)

    // 2. Enable --evidence-search and --evidence-verify -> preserves env, --all-tools, and other server
    res = runCli(CLAUDE_CLI, ['init', '--project', project, '--root', store, '--levels', 'l3', '--evidence-search', '--evidence-verify'], project, env)
    assert.equal(res.status, 0, res.stderr)
    let merged = JSON.parse(fs.readFileSync(mcpPath, 'utf8'))
    assert.deepEqual(merged.mcpServers.other, { command: 'other-bin', args: ['--x'] })
    cfg = merged.mcpServers.memex
    assert.deepEqual(cfg.env, { CUSTOM_USER_ENV: 'keep-me' })
    assert.ok(cfg.args.includes('--all-tools'), 'extra valid args must be preserved')
    assert.ok(cfg.args.includes('--evidence-search'))
    assert.ok(cfg.args.includes('--evidence-verify'))

    // 3. Re-run init WITHOUT specifying evidence flags -> preserves both true values!
    res = runCli(CLAUDE_CLI, ['init', '--project', project, '--root', store, '--levels', 'l3'], project, env)
    assert.equal(res.status, 0, res.stderr)
    cfg = JSON.parse(fs.readFileSync(mcpPath, 'utf8')).mcpServers.memex
    assert.ok(cfg.args.includes('--evidence-search'), 'unspecified --evidence-search must preserve existing true')
    assert.ok(cfg.args.includes('--evidence-verify'), 'unspecified --evidence-verify must preserve existing true')
    assert.ok(cfg.args.includes('--all-tools'))

    // 4. Live MCP round-trip with both enabled (and --all-tools preserved)
    let client = startMcpFromConfig(cfg, project, env)
    try {
      const initOut = await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't09-claude', version: '1' } })
      assert.equal(initOut.serverInfo.name, 'memex')
      client.notify('notifications/initialized')
      const tools = await client.request('tools/list')
      assert.equal(tools.tools.length, 10, 'preserved --all-tools must expose all 10 tools')
      await client.request('tools/call', {
        name: 'memory_write',
        arguments: {
          kind: 'fact',
          title: 'Gateway TLS minimum version',
          summary: 'Gateway enforces TLS 1.3 on external ingress',
          body: 'Gateway ingress enforces minimum protocol TLS 1.3 across production listeners.',
          scope: 'workspace',
          evidence: { source: 'doc://sec/tls', version: 'rev-1' },
        },
      })
      const searchRes = await client.request('tools/call', {
        name: 'memory_search',
        arguments: { query: 'What minimum TLS version does Gateway enforce?', source: 'doc://sec/tls' },
      })
      assert.equal(searchRes.structuredContent?.verification?.status, 'supported')
      assert.equal(searchRes.structuredContent?.verification?.accepted, true)
    } finally {
      await client.close()
    }

    // 5. Toggle true -> false via --no-evidence-verify while keeping --evidence-search
    res = runCli(CLAUDE_CLI, ['init', '--project', project, '--root', store, '--levels', 'l3', '--no-evidence-verify'], project, env)
    assert.equal(res.status, 0, res.stderr)
    cfg = JSON.parse(fs.readFileSync(mcpPath, 'utf8')).mcpServers.memex
    assert.ok(cfg.args.includes('--evidence-search'))
    assert.ok(!cfg.args.includes('--evidence-verify'))

    // Restart MCP and verify persistence + verify-off behavior
    client = startMcpFromConfig(cfg, project, env)
    try {
      await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't09-claude-2', version: '1' } })
      client.notify('notifications/initialized')
      const searchRes = await client.request('tools/call', {
        name: 'memory_search',
        arguments: { query: 'TLS 1.3', source: 'doc://sec/tls' },
      })
      assert.ok(Array.isArray(searchRes.structuredContent?.hits) && searchRes.structuredContent.hits.length === 1)
      assert.equal(searchRes.structuredContent?.verification, undefined, '--no-evidence-verify must turn off default verification')
    } finally {
      await client.close()
    }

    // 6. Non-managed memex server in .mcp.json is refused without overwriting
    const nonManaged = { mcpServers: { memex: { command: 'custom-memex', args: ['--custom'] } } }
    fs.writeFileSync(mcpPath, `${JSON.stringify(nonManaged, null, 2)}\n`)
    const bad = runCli(CLAUDE_CLI, ['init', '--project', project, '--root', store], project, env)
    assert.notEqual(bad.status, 0)
    assert.deepEqual(JSON.parse(fs.readFileSync(mcpPath, 'utf8')), nonManaged)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('T09: Codex adapter updates managed TOML section minimally, preserves user keys/comments/evidence options, and survives checkout relocation', async () => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'memex-codex-ev-'))
  try {
    const env = cleanEnv(join(dir, 'home'))
    const project = join(dir, 'codex project space')
    const store = join(dir, 'codex store space')
    fs.mkdirSync(project, { recursive: true })
    const tomlPath = join(env.CODEX_HOME, 'config.toml')

    // Pre-populate config.toml with user comments and unrelated server
    fs.mkdirSync(env.CODEX_HOME, { recursive: true })
    fs.writeFileSync(tomlPath, '# Top comment\nmodel = "gpt-6.1-sol"\n\n[mcp_servers.unrelated]\ncommand = "keep-bin"\n')

    // 1. Initial init with --evidence-search
    let res = runCli(CODEX_CLI, ['init', '--project', project, '--root', store, '--levels', 'l3', '--write-config', '--evidence-search'], project, env)
    assert.equal(res.status, 0, res.stderr)
    let parsed = parseCodexMemexSection(fs.readFileSync(tomlPath, 'utf8'))
    assert.ok(parsed.args.includes('--evidence-search'))
    assert.ok(!parsed.args.includes('--evidence-verify'))

    // Add user comment, extra --all-tools arg, and [mcp_servers.memex.env] subtable
    let rawToml = fs.readFileSync(tomlPath, 'utf8')
    const withExtraArgs = parsed.args.concat(['--all-tools'])
    rawToml = rawToml.replace(
      /args = \[.+\]/,
      `# user note inside memex section\nstartup_timeout_sec = 15\nargs = ${JSON.stringify(withExtraArgs)}\n\n[mcp_servers.memex.env]\nCUSTOM_TOKEN = "safe"`,
    )
    fs.writeFileSync(tomlPath, rawToml)

    // 2. Re-run with --evidence-verify (unspecified --evidence-search must remain true, custom TOML lines & subtable preserved!)
    res = runCli(CODEX_CLI, ['init', '--project', project, '--root', store, '--levels', 'l3', '--write-config', '--evidence-verify'], project, env)
    assert.equal(res.status, 0, res.stderr)
    const afterEnable = fs.readFileSync(tomlPath, 'utf8')
    assert.match(afterEnable, /^# Top comment/m)
    assert.match(afterEnable, /\[mcp_servers\.unrelated\]/)
    assert.match(afterEnable, /# user note inside memex section/)
    assert.match(afterEnable, /startup_timeout_sec = 15/)
    assert.match(afterEnable, /\[mcp_servers\.memex\.env\]\nCUSTOM_TOKEN = "safe"/)
    parsed = parseCodexMemexSection(afterEnable)
    assert.ok(parsed.args.includes('--evidence-search'), 'unspecified --evidence-search preserved')
    assert.ok(parsed.args.includes('--evidence-verify'), '--evidence-verify enabled')
    assert.ok(parsed.args.includes('--all-tools'), '--all-tools preserved')

    // 3. Idempotent re-run creates NO extra backup file
    const backupsBefore = fs.readdirSync(env.CODEX_HOME).filter((n) => n.endsWith('.bak')).length
    res = runCli(CODEX_CLI, ['init', '--project', project, '--root', store, '--levels', 'l3', '--write-config'], project, env)
    assert.equal(res.status, 0, res.stderr)
    assert.equal(fs.readFileSync(tomlPath, 'utf8'), afterEnable)
    assert.equal(fs.readdirSync(env.CODEX_HOME).filter((n) => n.endsWith('.bak')).length, backupsBefore)

    // 4. Toggle --no-evidence-search --no-evidence-verify
    res = runCli(CODEX_CLI, ['init', '--project', project, '--root', store, '--levels', 'l3', '--write-config', '--no-evidence-search', '--no-evidence-verify'], project, env)
    assert.equal(res.status, 0, res.stderr)
    parsed = parseCodexMemexSection(fs.readFileSync(tomlPath, 'utf8'))
    assert.ok(!parsed.args.includes('--evidence-search'))
    assert.ok(!parsed.args.includes('--evidence-verify'))
    assert.ok(parsed.args.includes('--all-tools'))

    // 5. Bootstrapped source copy moved to a new directory -> re-init updates absolute server path & preserves --evidence-verify
    const copyA = join(dir, 'checkout-A')
    const copyB = join(dir, 'checkout B moved')
    fs.mkdirSync(join(copyA, 'scripts'), { recursive: true })
    fs.copyFileSync(join(REPO_ROOT, 'package.json'), join(copyA, 'package.json'))
    fs.copyFileSync(join(REPO_ROOT, 'scripts/link-workspace.sh'), join(copyA, 'scripts/link-workspace.sh'))
    fs.cpSync(join(REPO_ROOT, 'packages'), join(copyA, 'packages'), {
      recursive: true,
      filter: (p) => !['node_modules', 'modules', '.git'].includes(basename(p)),
    })
    assert.equal(spawnSync('npm', ['run', 'bootstrap'], { cwd: copyA, env, encoding: 'utf8' }).status, 0)

    res = runCli(join(copyA, 'packages/memex-codex/bin/cli.mjs'), ['init', '--project', project, '--root', store, '--levels', 'l3', '--write-config', '--evidence-verify'], project, env)
    assert.equal(res.status, 0, res.stderr)
    parsed = parseCodexMemexSection(fs.readFileSync(tomlPath, 'utf8'))
    assert.equal(parsed.args[0], join(copyA, 'packages/memex-mcp/bin/server.mjs'))
    assert.ok(parsed.args.includes('--evidence-verify'))

    // Relocate checkoutA -> checkoutB, bootstrap, and re-run init without repeating --evidence-verify
    fs.renameSync(copyA, copyB)
    assert.equal(spawnSync('npm', ['run', 'bootstrap'], { cwd: copyB, env, encoding: 'utf8' }).status, 0)
    res = runCli(join(copyB, 'packages/memex-codex/bin/cli.mjs'), ['init', '--project', project, '--root', store, '--levels', 'l3', '--write-config'], project, env)
    assert.equal(res.status, 0, res.stderr)
    parsed = parseCodexMemexSection(fs.readFileSync(tomlPath, 'utf8'))
    assert.equal(parsed.args[0], join(copyB, 'packages/memex-mcp/bin/server.mjs'), 'relocated checkout server path must update')
    assert.ok(parsed.args.includes('--evidence-verify'), 'relocated checkout must preserve existing --evidence-verify')

    // Live MCP round-trip from relocated Codex config.toml
    const client = startMcpFromConfig(parsed, project, env)
    try {
      await client.request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't09-codex', version: '1' } })
      client.notify('notifications/initialized')
      await client.request('tools/call', {
        name: 'memory_write',
        arguments: {
          kind: 'decision',
          title: 'Codex relocation verification',
          summary: 'Relocated source install keeps timeout 3500ms',
          body: 'Relocated source install enforces upstream timeout 3500ms.',
          scope: 'workspace',
          evidence: { source: 'doc://codex/reloc', version: 'v2' },
        },
      })
      const searchRes = await client.request('tools/call', {
        name: 'memory_search',
        arguments: { query: 'What upstream timeout does relocated source install enforce?', source: 'doc://codex/reloc' },
      })
      assert.equal(searchRes.structuredContent?.verification?.status, 'supported')
      assert.equal(searchRes.structuredContent?.verification?.accepted, true)
    } finally {
      await client.close()
    }

    // 6. Non-managed [mcp_servers.memex] (custom command) is left untouched and prints snippet
    const customToml = '[mcp_servers.memex]\ncommand = "/usr/local/bin/custom-memex-wrapper"\nargs = ["--custom"]\n'
    fs.writeFileSync(tomlPath, customToml)
    const nonManagedRes = runCli(CODEX_CLI, ['init', '--project', project, '--root', store, '--write-config', '--evidence-verify'], project, env)
    assert.equal(nonManagedRes.status, 0, nonManagedRes.stderr)
    assert.equal(fs.readFileSync(tomlPath, 'utf8'), customToml, 'non-managed TOML entry must not be modified')
    assert.match(nonManagedRes.stdout, /\[mcp_servers\.memex\]/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
