/** Three successive, fixed-budget compactions. No model, network or real memory. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { materializeStoreContext } from '../../packages/memex-core/lib/context-pager.js'
import { AgentMemory } from '../../packages/memex-core/lib/engine.js'

const old = '必须保持 RULE_API_1 旧版接口。'
const next = '必须保持 RULE_API_1 新版接口。'
const sibling = '必须保持 RULE_API_10 独立接口。'
const drop = '取消约束 RULE_API_1。'
const keep = '必须保留 STORAGE_V2 本地副本。'
const idle = '整理记录。'
const budgetTokens = 1600
// Each checkpoint supplies only new user turns and an independently specified active set.
const cases = {
  'same-batch': [[[old, drop], []], [[keep], [keep]], [[idle], [keep]]],
  'same-message': [[[old + '\n' + drop], []], [[next], [next]], [[idle], [next]]],
  'reinstate': [[[old], [old]], [[drop, next], [next]], [[idle], [next]]],
  'one-message-reinstate': [[[old], [old]], [[drop + '\n' + next], [next]], [[idle], [next]]],
  'prefix': [[[old, sibling], [old, sibling]], [[drop], [sibling]], [[idle], [sibling]]],
  'cross-boundary': [[[old], [old]], [[drop], []], [[next], [next]]],
  'second-removal': [[[old], [old]], [[drop], []], [[next, drop], []]],
  'control': [[[keep], [keep]], [[sibling], [keep, sibling]], [[idle], [keep, sibling]]],
}

const results = []
for (const [name, steps] of Object.entries(cases)) {
  const dir = mkdtempSync(join(tmpdir(), 'memex-replay-'))
  const open = sessionId => new AgentMemory({ root: join(dir, 'store'), cwd: dir, sessionId, levels: ['l2'] })
  let engine = open('main')
  const originals = new Map()
  try {
    const other = open('other')
    try {
      other.captureCompaction({ rawTranscript: 'User: 必须保留 PRIVATE_NEIGHBOR。' })
    } finally {
      other.close()
    }
    for (const [index, [messages, expected]] of steps.entries()) {
      const rawTranscript = messages.map(content => JSON.stringify({ type: 'user', message: { role: 'user', content } })).join('\n')
      const receipt = engine.captureCompaction({ rawTranscript, compactionId: 'batch-' + index })
      const events = engine.store.listContextEvents(receipt.archiveRecordId)
      assert.deepEqual(events.map(event => event.content), messages)
      originals.set(receipt.archiveRecordId, events)
      if (process.argv.includes('--reopen')) {
        engine.close()
        engine = open('main')
      }
      for (const [id, rows] of originals) assert.deepEqual(engine.store.listContextEvents(id), rows)
      const pinned = engine.store.list({ ...engine.visibilityFilter(), status: 'pinned' })
      const ledger = pinned.find(card => card.provenance?.rollingLedger === 'constraints')
      const active = ledger?.provenance.rollingItems.map(item => item.text) ?? []
      const options = { budgetTokens, enforceTotalBudget: true, alwaysIncludeIds: [...originals.keys()] }
      const page = engine.materializeContext(options)
      // The engine facade always includes pinned cards. Exercise the episode
      // projection separately, so a correct card cannot hide a broken replay.
      const episodes = { ...options, ...engine.visibilityFilter(), store: engine.store, kind: 'episode' }
      const archive = materializeStoreContext(episodes)
      const rendered = materializeStoreContext({ ...episodes, includeCanonicalEvents: false })
      const issues = []
      if (JSON.stringify(active) !== JSON.stringify(expected)) issues.push('ledger')
      for (const [view, output] of Object.entries({ page, archive, rendered })) {
        if (output.tokens > budgetTokens) issues.push(view + '-budget')
        if (output.text.includes('PRIVATE_NEIGHBOR')) issues.push(view + '-isolation')
        for (const line of [old, next, sibling, keep]) {
          if (output.text.includes(line) !== expected.includes(line)) {
            issues.push(view + (expected.includes(line) ? '-missing ' : '-stale ') + line)
          }
        }
      }
      results.push({ name, step: index + 1, active, expected, issues, tokens: page.tokens, archiveTokens: archive.tokens, renderedTokens: rendered.tokens })
    }
  } finally {
    engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
const passed = results.filter(row => !row.issues.length).length
console.log(JSON.stringify({ node: process.version, budgetTokens, reopen: process.argv.includes('--reopen'), passed, total: results.length, results }, null, 2))
if (passed !== results.length) process.exitCode = 1
