import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { REPO_ROOT, inspectMcpTools } from './helpers/mcp-client.mjs'

const listMcpTools = (extraArgs = []) =>
  inspectMcpTools(extraArgs, { useTestLoader: false, clientName: 'doc-check', clientVersion: '1' })

test('T12a: all 15 package manifests share version 0.67.0 and match live MCP serverInfo.version', async () => {
  const pkgPaths = [
    join(REPO_ROOT, 'package.json'),
    ...fs.readdirSync(join(REPO_ROOT, 'packages'))
      .map((name) => join(REPO_ROOT, 'packages', name, 'package.json'))
      .filter((p) => fs.existsSync(p))
      .sort(),
  ]
  assert.equal(pkgPaths.length, 15, 'expected root + 14 workspace package.json files')
  for (const p of pkgPaths) {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'))
    assert.equal(data.version, '0.67.0', `manifest version drift in ${p}`)
  }
  const defaultMcp = await listMcpTools()
  assert.equal(defaultMcp.serverVersion, '0.67.0')
})

test('T12a: documented core exports, 4 default / 10 extended MCP tools, storage root, and R0 vocabulary match live code', async () => {
  const engineMod = await import('@qiuxu/memex-core/engine')
  const storeMod = await import('@qiuxu/memex-core/store')
  const verifierMod = await import('@qiuxu/memex-core/evidence-verifier')
  assert.equal(typeof engineMod.AgentMemory, 'function')
  assert.equal(typeof engineMod.defaultMemoryRoot, 'function')
  assert.equal(typeof storeMod.LocalStoreCore, 'function')
  assert.equal(typeof verifierMod.verifySearchEvidence, 'function')

  const defaultMcp = await listMcpTools()
  const allMcp = await listMcpTools(['--all-tools'])
  assert.deepEqual(defaultMcp.toolNames, ['memory_search', 'memory_open', 'memory_write', 'memory_set_status'])
  assert.equal(allMcp.toolNames.length, 10)
  const extendedOnly = allMcp.toolNames.filter((n) => !defaultMcp.toolNames.includes(n))
  assert.deepEqual(
    extendedOnly.sort(),
    ['memory_compress', 'memory_forget', 'memory_grep', 'memory_index', 'memory_list', 'memory_restore'],
  )

  const readme = fs.readFileSync(join(REPO_ROOT, 'README.md'), 'utf8')
  const integrations = fs.readFileSync(join(REPO_ROOT, 'docs/integrations.md'), 'utf8')
  const mcpDoc = fs.readFileSync(join(REPO_ROOT, 'docs/integrations/mcp.md'), 'utf8')
  const installDoc = fs.readFileSync(join(REPO_ROOT, 'docs/install.md'), 'utf8')
  const securityDoc = fs.readFileSync(join(REPO_ROOT, 'SECURITY.md'), 'utf8')
  const r0Reg = JSON.parse(fs.readFileSync(join(REPO_ROOT, 'docs/research/2026-12-03/research-register.json'), 'utf8'))

  for (const ghost of ['createMemexEngine', 'memory_gc', 'memory_status']) {
    assert.ok(!readme.includes(ghost), `README.md must not reference non-existent ${ghost}`)
    assert.ok(!integrations.includes(ghost), `docs/integrations.md must not reference non-existent ${ghost}`)
    assert.ok(!mcpDoc.includes(ghost), `docs/integrations/mcp.md must not reference non-existent ${ghost}`)
  }
  assert.ok(!readme.includes('~1–10 ms on local archives'), 'generalized 1–10 ms claim must be removed')

  for (const toolName of allMcp.toolNames) {
    assert.ok(readme.includes(toolName), `README.md must mention actual tool ${toolName}`)
    assert.ok(integrations.includes(toolName), `docs/integrations.md must mention actual tool ${toolName}`)
    assert.ok(mcpDoc.includes(toolName), `docs/integrations/mcp.md must mention actual tool ${toolName}`)
  }

  for (const state of r0Reg.lifecycle_vocabulary) {
    assert.ok(readme.includes(state), `README.md R0 section must match research-register lifecycle state ${state}`)
  }

  assert.match(installDoc, /--branch v0\.6[67]\.0/)
  assert.match(installDoc, /--\[no-\]evidence-search/)
  assert.match(installDoc, /--\[no-\]evidence-verify/)
  assert.match(securityDoc, /\$MEMEX_HOME/)
  assert.match(securityDoc, /~\/\.memex/)
})
