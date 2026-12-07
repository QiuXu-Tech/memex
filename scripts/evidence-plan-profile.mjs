#!/usr/bin/env node
/**
 * Development calibration profiler for adaptive scoped evidence query planning (T06).
 * Compares `source_first`, `fts_first`, and `adaptive` across bucket sizes
 * 1 / 4 / 16 / 64 / 256 / 4096 (sparse/dense, hit/miss, single/multi-version),
 * capturing SQLite version, EXPLAIN QUERY PLAN diagnostics, and p50/p95/p99.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { DEFAULT_PLAN_CALIBRATION } from '../packages/memex-core/lib/evidence-query-plan.js'
import { LocalStoreCore } from '../packages/memex-core/lib/store.js'
import { percentileNearestRank } from './bench/manifest.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')

const BUCKET_SIZES = [1, 4, 16, 64, 256, 4096]
const dir = mkdtempSync(join(tmpdir(), 'memex-plan-prof-'))

try {
  const store = new LocalStoreCore({ root: dir, capacityTokens: 500_000_000 })
  const db = store.database()
  const sqliteVersion = db.prepare('SELECT sqlite_version() AS v').get().v

  db.exec('BEGIN IMMEDIATE')
  const insRec = db.prepare(`
    INSERT INTO records (id, workspace_key, workspace, scope, session_id, kind, title, summary, use_when, tags_json, links_json, provenance_json, path, tokens, bytes, trust, status, created_at, updated_at, cold, abstract, terms_indexed, revision)
    VALUES (?, 'ws-prof', '', 'workspace', '', 'fact', ?, ?, '', '{}', '{}', ?, ?, 50, 200, 'trusted', 'active', ?, ?, 0, '', 1, 1)
  `)
  const insFts = db.prepare('INSERT INTO records_fts (rowid, title, summary, use_when, tags, abstract) VALUES (?, ?, ?, ?, ?, ?)')
  mkdirSync(join(dir, 'records'), { recursive: true })

  for (const bSize of BUCKET_SIZES) {
    const src = `prof://bucket/${bSize}`
    for (let i = 0; i < bSize; i += 1) {
      const id = `rec-p${bSize}-${i}`
      const isNeedle = i === bSize - 1
      const title = isNeedle
        ? `Helios Conduit calibration needle ${bSize}`
        : `Standard operational telemetry heartbeat frame ${i} in bucket ${bSize}`
      const summary = isNeedle
        ? `Calibration target summary ${bSize}`
        : `Dense common operational frame summary ${i}`
      const body = `---\nid: "${id}"\n---\n${title}\n${summary}\n`
      const p = join(dir, 'records', `${id}.md`)
      writeFileSync(p, body)
      const prov = JSON.stringify({
        evidence: { source: src, version: `v${(i % 4) + 1}`, observedAt: '2026-11-01T00:00:00.000Z' },
      })
      const r = insRec.run(id, title, summary, prov, p, 1_700_000_000_000 + i, 1_700_000_000_000 + i)
      insFts.run(r.lastInsertRowid, title, summary, '', '', '')
    }
  }
  db.exec('COMMIT')

  // Capture diagnostic EXPLAIN QUERY PLAN (never used as runtime control flow)
  const srcExpr = "CASE WHEN json_valid(r.provenance_json) THEN json_extract(r.provenance_json, '$.evidence.source') ELSE NULL END"
  const eqpSourceFirst = db.prepare(`
    EXPLAIN QUERY PLAN SELECT r.* FROM records r INDEXED BY records_evidence_source_index CROSS JOIN records_fts ON r.rowid = records_fts.rowid
    WHERE records_fts MATCH ? AND r.workspace_key = ? AND ${srcExpr} = ? ORDER BY rank, r.rowid LIMIT 40
  `).all('"Calibration" OR "operational"', 'ws-prof', 'prof://bucket/4096')
  const eqpFtsFirst = db.prepare(`
    EXPLAIN QUERY PLAN SELECT r.* FROM records_fts JOIN records r ON r.rowid = records_fts.rowid
    WHERE records_fts MATCH ? AND r.workspace_key = ? AND ${srcExpr} = ? ORDER BY rank, r.rowid LIMIT 40
  `).all('"Calibration" OR "operational"', 'ws-prof', 'prof://bucket/4096')

  const matrix = []
  for (const bSize of BUCKET_SIZES) {
    const src = `prof://bucket/${bSize}`
    const queries = [
      { kind: 'sparse_hit', query: `Calibration target ${bSize}` },
      { kind: 'dense_miss_fallback', query: 'Nonexistent Phantom operational frame' },
      { kind: 'multi_ver_scoped', query: 'operational telemetry frame', version: 'v2' },
    ]
    for (const qSpec of queries) {
      const timings = { source_first: [], fts_first: [], auto: [] }
      let autoChosen = null
      for (let iter = 0; iter < 15; iter += 1) {
        for (const mode of ['source_first', 'fts_first', 'auto']) {
          const trace = {}
          const t0 = performance.now()
          store.search({
            query: qSpec.query,
            source: src,
            ...(qSpec.version ? { version: qSpec.version } : {}),
            workspaceKey: 'ws-prof',
            scopes: ['workspace'],
            evidenceSearch: true,
            limit: 5,
            ...(mode === 'auto' ? {} : { _forceEvidencePlan: mode }),
            _planTrace: trace,
          })
          timings[mode].push(performance.now() - t0)
          if (mode === 'auto') autoChosen = trace.plan?.strategy
        }
      }
      matrix.push({
        bucketSize: bSize,
        queryKind: qSpec.kind,
        autoSelectedStrategy: autoChosen,
        sourceFirstMs: { p50: percentileNearestRank(timings.source_first, 0.50), p95: percentileNearestRank(timings.source_first, 0.95) },
        ftsFirstMs: { p50: percentileNearestRank(timings.fts_first, 0.50), p95: percentileNearestRank(timings.fts_first, 0.95) },
        autoMs: { p50: percentileNearestRank(timings.auto, 0.50), p95: percentileNearestRank(timings.auto, 0.95) },
      })
    }
  }
  store.close()

  const planFileBytes = readFileSync(join(REPO_ROOT, 'packages/memex-core/lib/evidence-query-plan.js'))
  const profileOut = {
    schemaVersion: 'memex-v067-query-plan-profile-1.0',
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    sqliteVersion,
    calibration: DEFAULT_PLAN_CALIBRATION,
    plannerCodeSha256: createHash('sha256').update(planFileBytes).digest('hex'),
    eqpDiagnostics: {
      sourceFirstRankedFallback: eqpSourceFirst,
      ftsFirstRankedFallback: eqpFtsFirst,
    },
    matrix,
  }
  const outPath = join(REPO_ROOT, 'docs/research/v0.67/query-plan-profile.json')
  writeFileSync(outPath, `${JSON.stringify(profileOut, null, 2)}\n`)
  console.log('Saved query-plan-profile.json; 4096 dense_miss_fallback:', matrix.find((m) => m.bucketSize === 4096 && m.queryKind === 'dense_miss_fallback'))
} finally {
  rmSync(dir, { recursive: true, force: true })
}
