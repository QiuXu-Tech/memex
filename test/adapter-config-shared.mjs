import assert from 'node:assert/strict'
import {
  chmodSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  MANAGED_MCP_VALUE_FLAGS,
  PRESERVED_MCP_VALUE_FLAGS,
  clipUtf16WithSuffix,
  formatMarkedManualSection,
  mergeManagedMcpArgs,
  parseAdapterLevels,
  readJsonObjectOrFallback,
  readTextFollowSymlinkOrEmpty,
  splitUtf16SurrogateSafe,
  upsertMarkedManualSection,
  writeJsonAtomicSync,
} from '@qiuxu/memex-core/adapter-config'

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'memex-adapter-config-'))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('parseAdapterLevels normalizes comma-separated l2/l3 tokens and drops unknown values', () => {
  assert.deepEqual(parseAdapterLevels('l2,l3'), ['l2', 'l3'])
  assert.deepEqual(parseAdapterLevels(' l3 , l1 , invalid , l2 '), ['l3', 'l2'])
  assert.deepEqual(parseAdapterLevels('L2,L3'), [])
  assert.deepEqual(parseAdapterLevels(''), [])
  assert.deepEqual(parseAdapterLevels(undefined), [])
  assert.deepEqual(parseAdapterLevels(null), [])

  assert.ok(MANAGED_MCP_VALUE_FLAGS.has('--root'))
  assert.ok(MANAGED_MCP_VALUE_FLAGS.has('--cwd'))
  assert.ok(PRESERVED_MCP_VALUE_FLAGS.has('--capacity'))
  assert.ok(PRESERVED_MCP_VALUE_FLAGS.has('--queue-limit'))
})

test('mergeManagedMcpArgs replaces managed flags, preserves capacity/queue-limit, and toggles --no-context-tools', () => {
  const baseV1 = [
    '/opt/checkout-a/packages/memex-mcp/bin/server.mjs',
    '--root', '/store/a',
    '--agent', 'claude-code',
    '--model', 'claude-sonnet-5-5',
    '--levels', 'l2,l3',
    '--cwd', '/proj/a',
  ]
  const previous = [
    '/opt/old/packages/memex-mcp/bin/server.mjs',
    '--root', '/store/old',
    '--agent', 'claude-code',
    '--model', 'old-model',
    '--levels', 'l3',
    '--session', 'legacy-session',
    '--cwd', '/proj/old',
    '--capacity', '32000',
    '--queue-limit', '64',
    '--request-deadline-ms', '15000',
    '--all-tools',
    '--all-tools',
    '--evidence-search',
    '--context-tools',
  ]

  const step1 = mergeManagedMcpArgs(baseV1, previous, {
    evidenceSearch: undefined,
    evidenceVerify: true,
    contextTools: undefined,
  })
  assert.equal(step1.evidenceSearch, true)
  assert.equal(step1.evidenceVerify, true)
  assert.equal(step1.contextTools, true)
  assert.deepEqual(step1.args, [
    ...baseV1,
    '--capacity', '32000',
    '--queue-limit', '64',
    '--request-deadline-ms', '15000',
    '--all-tools',
    '--evidence-search',
    '--evidence-verify',
    '--context-tools',
  ])

  const baseV2 = [
    '/opt/checkout-b/packages/memex-mcp/bin/server.mjs',
    '--root', '/store/b',
    '--agent', 'codex',
    '--model', 'gpt-6.1-sol',
    '--levels', 'l3',
  ]
  const step2 = mergeManagedMcpArgs(baseV2, step1.args, {
    evidenceSearch: undefined,
    evidenceVerify: false,
    contextTools: false,
  })
  assert.equal(step2.evidenceSearch, true)
  assert.equal(step2.evidenceVerify, false)
  assert.equal(step2.contextTools, false)
  assert.ok(!step2.args.includes('--context-tools'))
  assert.ok(!step2.args.includes('--evidence-verify'))
  assert.ok(step2.args.includes('--evidence-search'))
  assert.ok(!step2.args.includes('--cwd'))
  assert.equal(step2.args[step2.args.indexOf('--capacity') + 1], '32000')
  assert.equal(step2.args[step2.args.indexOf('--queue-limit') + 1], '64')
})

test('upsertMarkedManualSection inserts/replaces idempotently and rejects orphan or duplicate markers', () => {
  const fresh = upsertMarkedManualSection('', '# Manual v1', 'CLAUDE.md')
  assert.equal(fresh, `${formatMarkedManualSection('# Manual v1')}\n`)
  assert.equal(upsertMarkedManualSection(fresh, '# Manual v1', 'CLAUDE.md'), fresh)

  const existing = '# Project Rules\n\n  \n'
  const appended = upsertMarkedManualSection(existing, '# Manual v1', 'AGENTS.md')
  assert.ok(appended.startsWith(existing))
  assert.equal((appended.match(/<!-- memex:start -->/g) ?? []).length, 1)

  const withFooter = `${appended}\n## Team Footer\nKeep intact.\n`
  const updated = upsertMarkedManualSection(withFooter, 'Root: $MEMEX_HOME · literal $$ and $&', 'AGENTS.md')
  assert.ok(updated.includes('Root: $MEMEX_HOME · literal $$ and $&'))
  assert.ok(updated.endsWith('\n## Team Footer\nKeep intact.\n'))

  const invalidCases = [
    ['orphan start', '# Header\n<!-- memex:start -->\nunfinished\n'],
    ['orphan end', '# Header\norphaned body\n<!-- memex:end -->\n'],
    ['reversed markers', '<!-- memex:end -->\nmiddle\n<!-- memex:start -->\n'],
    [
      'duplicate blocks',
      '<!-- memex:start -->\nA\n<!-- memex:end -->\n<!-- memex:start -->\nB\n<!-- memex:end -->\n',
    ],
  ]
  for (const [label, broken] of invalidCases) {
    assert.throws(
      () => upsertMarkedManualSection(broken, '# Manual', '/repo/CLAUDE.md'),
      /\/repo\/CLAUDE\.md: incomplete or duplicate memex manual markers/,
      `expected strict rejection for ${label}`,
    )
  }
})

test('JSON and symlink file helpers preserve valid symlinks and reject non-objects or dangling symlinks', () => {
  withTempDir((dir) => {
    const missingJson = join(dir, 'nested', 'missing.json')
    const fallback = { mcpServers: {} }
    assert.equal(readJsonObjectOrFallback(missingJson, fallback), fallback)
    assert.equal(readTextFollowSymlinkOrEmpty(join(dir, 'nested', 'missing.md')), '')

    const badJsonPath = join(dir, 'bad.json')
    for (const raw of ['{invalid', 'null', '[]', '"str"', '42', 'true']) {
      writeFileSync(badJsonPath, raw)
      assert.throws(
        () => readJsonObjectOrFallback(badJsonPath, {}),
        new RegExp(`cannot read configuration ${badJsonPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`),
      )
    }

    const realJson = join(dir, 'shared-mcp.json')
    const linkJson = join(dir, '.mcp.json')
    writeFileSync(realJson, '{"mcpServers":{"keep":{"command":"keep"}}}\n')
    chmodSync(realJson, 0o640)
    symlinkSync(realJson, linkJson)

    const loaded = readJsonObjectOrFallback(linkJson, {})
    loaded.mcpServers.memex = { command: 'node', args: ['server.mjs'] }
    writeJsonAtomicSync(linkJson, loaded)

    assert.ok(lstatSync(linkJson).isSymbolicLink())
    assert.equal(statSync(realJson).mode & 0o777, 0o640)
    assert.deepEqual(JSON.parse(readFileSync(realJson, 'utf8')), loaded)
    assert.equal(readTextFollowSymlinkOrEmpty(linkJson), `${JSON.stringify(loaded, null, 2)}\n`)

    const danglingMd = join(dir, 'AGENTS.md')
    symlinkSync(join(dir, 'nonexistent-target.md'), danglingMd)
    assert.throws(() => readTextFollowSymlinkOrEmpty(danglingMd), { code: 'ENOENT' })
    assert.ok(lstatSync(danglingMd).isSymbolicLink())

    const danglingJson = join(dir, 'dangling-settings.json')
    symlinkSync(join(dir, 'nonexistent-settings.json'), danglingJson)
    assert.throws(() => readJsonObjectOrFallback(danglingJson, {}), /cannot read configuration/)
    assert.ok(lstatSync(danglingJson).isSymbolicLink())
  })
})

test('splitUtf16SurrogateSafe and clipUtf16WithSuffix never split emoji or CJK surrogate pairs', () => {
  assert.deepEqual(splitUtf16SurrogateSafe('', 8), [''])
  const sample = 'ab😀cd𠀀e😀😀f'
  const fatalUtf8 = new TextDecoder('utf-8', { fatal: true })

  for (const chunkSize of [2, 3, 4, 5, 7]) {
    const chunks = splitUtf16SurrogateSafe(sample, chunkSize)
    assert.equal(chunks.join(''), sample)
    for (const chunk of chunks) {
      assert.ok(chunk.length >= 1 && chunk.length <= chunkSize)
      assert.equal(chunk.isWellFormed(), true)
      assert.equal(fatalUtf8.decode(Buffer.from(chunk, 'utf8')), chunk)
    }
  }

  assert.deepEqual(splitUtf16SurrogateSafe('abc😀def', 4), ['abc', '😀de', 'f'])
  const malformedHighs = '\uD800'.repeat(5)
  assert.equal(splitUtf16SurrogateSafe(malformedHighs, 2).join(''), malformedHighs)

  const suffix = '…[clipped]'
  const clippedOnHigh = clipUtf16WithSuffix('abc😀def', 14, suffix)
  assert.equal(clippedOnHigh, `abc${suffix}`)
  assert.equal(clippedOnHigh.isWellFormed(), true)
  assert.equal(clipUtf16WithSuffix('abc😀', 20, suffix), 'abc😀')
})
