#!/usr/bin/env node
// Paired local SQLite study. Run from a candidate checkout with the source
// of the frozen baseline available in a separate checkout.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import { percentileNearestRank } from './manifest.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const baselineRoot = process.argv[2]
if (!baselineRoot) throw new Error('Usage: node scripts/bench/evidence-cutoff-plans.mjs BASELINE_CHECKOUT [SAMPLES=24] [--forced]')
const samples = Number(process.argv[3] ?? 24)
if (!Number.isSafeInteger(samples) || samples < 8) throw new Error('Use at least eight samples')
const baselineFile = resolve(baselineRoot, 'packages/memex-core/lib/store.js')
const candidateFile = resolve(here, '../../packages/memex-core/lib/store.js')
const { LocalStoreCore: Baseline } = await import(pathToFileURL(baselineFile))
const { LocalStoreCore: Candidate } = await import(pathToFileURL(candidateFile))
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex')

const early = '2026-01-01T00:00:00.000Z'
const late = '2026-02-01T00:00:00.000Z'
const expiry = '2026-03-01T00:00:00.000Z'
const now = '2026-02-14T00:00:00.000Z'
const source = group => `synthetic://cutoff-plan/${group}`
const work = mkdtempSync(join(tmpdir(), 'memex-cutoff-plans-'))
const stores = []
const rows = [
  ['wide', 1024],
  ['narrow', 16],
  ['background-a', 1024],
  ['background-b', 1024],
]
const request = {
  evidenceSearch: true, workspaceKey: 'fixture', scopes: ['workspace', 'session'], sessionId: 'main',
  limit: 5, source: source('wide'), asOfIso: now, excludeExpired: true, excludeSuperseded: true,
  query: '"signed ledger"',
}
const cases = [
  ['early-dense', { evidenceCutoff: early }, ['wide-0', 'wide-1', 'wide-2', 'wide-3', 'wide-4']],
  ['early-version', { evidenceCutoff: early, version: 'v2' }, ['wide-1', 'wide-3', 'wide-5']],
  ['early-title', { evidenceCutoff: early, query: 'signed ledger' }, ['wide-0', 'wide-1', 'wide-2', 'wide-3', 'wide-4']],
  ['early-sparse', { evidenceCutoff: early, query: '"uncommon receipt"' }, ['wide-0']],
  ['empty', { evidenceCutoff: '2025-12-31T23:59:59.999Z' }, []],
  ['near-current', { evidenceCutoff: now }],
  ['no-cutoff', {}],
  ['narrow', { evidenceCutoff: early, source: source('narrow') }, ['narrow-0', 'narrow-1', 'narrow-2', 'narrow-3', 'narrow-4']],
  ['literal-anchor', { evidenceCutoff: early, query: 'code-2026' }, ['wide-0']],
]

function seed(store) {
  const db = store.database()
  const bodyPath = join(work, 'record.md')
  const add = db.prepare(`
    INSERT INTO records (id, workspace_key, scope, session_id, kind, title, summary, provenance_json, path, status, created_at, updated_at, terms_indexed)
    VALUES (?, ?, ?, ?, 'fact', ?, ?, ?, ?, ?, 1767225600000, 1767225600000, 1)
  `)
  const term = db.prepare('INSERT INTO record_terms (record_id, term_hash) VALUES (?, ?)')
  const fts = db.prepare('INSERT INTO records_fts (rowid, title, summary, use_when, tags, abstract) VALUES (?, ?, ?, \'\', \'\', \'\')')
  db.exec('BEGIN')
  for (const [group, count] of rows) {
    for (let i = 0; i < count; i += 1) {
      const workspace = i === 8 ? 'private' : 'fixture'
      const scope = i === 7 ? 'session' : 'workspace'
      const session = i === 7 ? 'other' : ''
      const status = i === 11 ? 'superseded' : 'active'
      const title = i === 0 ? 'Signed ledger, uncommon receipt, code-2026' : 'Signed ledger'
      const summary = 'Synthetic historical ledger.'
      const observedAt = i === 9 ? '2026-01-01T00:00:00Z' : i < 9 || i === 11 ? early : late
      const evidence = { source: source(group), version: i % 2 === 0 ? 'v1' : 'v2', observedAt, validUntil: i === 6 ? early : expiry }
      const id = `${group}-${i}`
      const row = add.run(id, workspace, scope, session, title, summary, JSON.stringify({ evidence }), bodyPath, status)
      fts.run(row.lastInsertRowid, title, summary)
      if (i === 0) term.run(id, 3975112653) // FNV-1a hash of code-2026
    }
  }
  db.exec('COMMIT')
  return db.prepare('SELECT sqlite_version() AS version').get().version
}

function search(store, query) {
  const trace = {}
  const start = performance.now()
  const { hits } = store.search({ ...query, _planTrace: trace })
  const ms = performance.now() - start
  return {
    ms,
    ids: hits.map(hit => hit.id),
    stages: [trace.candidateIdsStage1, trace.candidateIdsStage2],
    plan: trace.plan,
    anchorPlan: trace.anchorPlan,
  }
}

const summarize = values => ({
  p50: percentileNearestRank(values, 0.50),
  p95: percentileNearestRank(values, 0.95),
  p99: percentileNearestRank(values, 0.99),
  ms: values,
})

try {
  writeFileSync(join(work, 'record.md'), 'Synthetic historical ledger.\n')
  stores.push(new Baseline({ root: join(work, 'baseline'), capacityTokens: 500_000_000 }))
  stores.push(new Candidate({ root: join(work, 'candidate'), capacityTokens: 500_000_000 }))
  const [sqlite] = stores.map(seed)
  const matrix = {}
  for (const [label, options, expected] of cases) {
    console.error(label)
    const query = { ...request, ...options }
    const initial = stores.map(store => search(store, query))
    assert.deepEqual(initial[1].ids, initial[0].ids, label)
    assert.deepEqual(initial[1].stages, initial[0].stages, label)
    if (expected) assert.deepEqual(initial[0].ids, expected, label)
    for (let i = 0; i < 4; i += 1) stores.forEach(store => search(store, query))
    const times = [[], []]
    for (let i = 0; i < samples; i += 1) {
      for (const n of i % 2 ? [1, 0] : [0, 1]) {
        const result = search(stores[n], query)
        assert.deepEqual(result.ids, initial[0].ids, label)
        assert.deepEqual(result.stages, initial[0].stages, label)
        times[n].push(result.ms)
      }
    }
    const measured = matrix[label] = {
      baseline: { plan: initial[0].plan, anchorPlan: initial[0].anchorPlan, ...summarize(times[0]) },
      candidate: { plan: initial[1].plan, anchorPlan: initial[1].anchorPlan, ...summarize(times[1]) },
      ids: initial[0].ids,
      stages: initial[0].stages,
    }
    if (label === 'early-dense' && process.argv.includes('--forced')) {
      measured.forced = {}
      for (const force of ['source_first', 'fts_first']) {
        const forcedQuery = { ...query, _forceEvidencePlan: force }
        for (let i = 0; i < 4; i += 1) search(stores[0], forcedQuery)
        measured.forced[force] = summarize(Array.from({ length: samples }, () => {
          const result = search(stores[0], forcedQuery)
          assert.deepEqual(result.ids, initial[0].ids, label + ' ' + force)
          assert.deepEqual(result.stages, initial[0].stages, label + ' ' + force)
          return result.ms
        }))
      }
    }
  }
  console.log(JSON.stringify({
    schemaVersion: 1, node: process.version, sqlite, platform: process.platform, arch: process.arch,
    baselineSha256: digest(baselineFile), candidateSha256: digest(candidateFile), scriptSha256: digest(fileURLToPath(import.meta.url)),
    rows: Object.fromEntries(rows), samples, cutoff: early, nearCurrent: now, matrix,
  }, null, 2))
} finally {
  stores.forEach(store => store.close())
  rmSync(work, { recursive: true, force: true })
}
