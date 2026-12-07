import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { memoryQueryTerms } from '../packages/memex-core/index.js'
import { chooseEvidencePlan, DEFAULT_PLAN_CALIBRATION } from '../packages/memex-core/lib/evidence-query-plan.js'
import { LocalStoreCore, recordBodyFromFile } from '../packages/memex-core/lib/store.js'

function fnv1a32(text) {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/** Frozen v0.66.0 reference #evidenceSearch oracle for strict candidate & ordering equivalence. */
function referenceV066EvidenceSearch(store, rawQuery) {
  const query = { excludeSuperseded: rawQuery.status === undefined, excludeExpired: rawQuery.includeExpired !== true, ...rawQuery }
  const db = store.database()
  const limit = Number.isSafeInteger(query.limit) && query.limit > 0 ? Math.min(query.limit, 100) : 12
  const quotes = [...String(query.query).matchAll(/"([^"\n]{2,160})"/gu)].slice(0, 4)
  const phrases = quotes.map((m) => m[1].toLowerCase())
  const topic = quotes.reduce((text, m) => text.replace(m[0], ' '), String(query.query))
  const terms = memoryQueryTerms(topic, query.maxTerms).map((t) => t.toLowerCase())
  const anchors = terms.filter((t) => /[0-9_/:]/.test(t) || (terms.length === 1 && t.includes('-'))).slice(0, 4)
  const lexical = terms.filter((t) => [...t].length >= 3)
  const { clauses, params } = store.workspaceClause(query, { alias: 'r.' })
  const where = clauses.map((c) => ` AND ${c}`).join('')
  const cap = Math.min(80, Math.max(16, limit * 8))
  const ftsTerm = (t) => `"${t.replaceAll('"', '""')}"`
  const scoped = query.source !== undefined
  const from = scoped
    ? 'records r INDEXED BY records_evidence_source_index CROSS JOIN records_fts'
    : 'records_fts JOIN records r'
  const fts = (expr, ranked) => db.prepare(`
    SELECT r.* FROM ${from} ON r.rowid = records_fts.rowid
    WHERE records_fts MATCH ? ${where} ${ranked ? (scoped ? 'ORDER BY rank, r.rowid' : 'ORDER BY rank, r.rowid') : 'ORDER BY r.rowid'} LIMIT ?
  `).all(expr, ...params, cap)

  const boundary = anchors.map((t) =>
    new RegExp('(?:^|[^a-z0-9_./:-])' + t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=$|[^a-z0-9_./:-]|[.]($|\\s))', 'i'))

  const scoreRows = (rows) => {
    const ranked = []
    for (const row of rows) {
      const title = row.title.toLowerCase()
      const metadata = [row.id, title, row.summary, row.use_when, row.abstract].join(' ').toLowerCase()
      const matches = (text) => boundary.every((p) => p.test(text)) && phrases.every((ph) => text.includes(ph))
      let text = metadata
      if (!matches(text)) {
        text += '\n' + recordBodyFromFile(readFileSync(row.path, 'utf8')).toLowerCase()
        if (!matches(text)) continue
      }
      const score = terms.reduce((n, t) => n + 3 * Number(title.includes(t)) + Number(text.includes(t)), 0)
      if (!score && !phrases.length && row.id !== query.query) continue
      ranked.push({ row, score: score + (anchors.includes(row.id.toLowerCase()) ? 100 : 0) })
    }
    ranked.sort((a, b) => b.score - a.score || b.row.updated_at - a.row.updated_at || a.row.id.localeCompare(b.row.id))
    return ranked.slice(0, limit).map(({ row }) => row.id)
  }

  let initialRows
  if (anchors.length) {
    const slots = anchors.map(() => '?').join(', ')
    initialRows = db.prepare(`
      SELECT r.* FROM records r WHERE r.id IN (
        SELECT id FROM records WHERE id IN (${slots})
        UNION SELECT record_id FROM record_terms WHERE term_hash IN (${slots})
      ) ${where} ORDER BY (r.id IN (${slots})) DESC, r.updated_at DESC, r.rowid ASC LIMIT ?
    `).all(...anchors, ...anchors.map(fnv1a32), ...params, ...anchors, cap)
  } else if (lexical.length) {
    initialRows = fts('title : (' + lexical.map(ftsTerm).join(' AND ') + ')', false)
  } else {
    initialRows = []
  }

  const candidateIdsStage1 = initialRows.map((r) => r.id)
  let hitIds = scoreRows(initialRows)
  let candidateIdsStage2 = null
  if (!hitIds.length) {
    const retryTerms = [...new Set([...anchors, ...phrases, ...lexical])].filter((t) => [...t].length >= 3)
    if (retryTerms.length) {
      const retryRows = fts(retryTerms.map(ftsTerm).join(' OR '), true)
      candidateIdsStage2 = retryRows.map((r) => r.id)
      hitIds = scoreRows(retryRows)
    }
  }
  return { candidateIdsStage1, candidateIdsStage2, hitIds }
}

test('T06-1: chooseEvidencePlan selects source_first on small buckets and fts_first on large buckets', () => {
  assert.equal(chooseEvidencePlan({ hasSource: false, indexRowsCapped: 0 }).strategy, 'fts_first')
  assert.equal(chooseEvidencePlan({ hasSource: true, indexRowsCapped: 1 }).strategy, 'source_first')
  assert.equal(chooseEvidencePlan({ hasSource: true, indexRowsCapped: DEFAULT_PLAN_CALIBRATION.sourceFirstMaxRows }).strategy, 'source_first')
  assert.equal(chooseEvidencePlan({ hasSource: true, indexRowsCapped: DEFAULT_PLAN_CALIBRATION.sourceFirstMaxRows + 1 }).strategy, 'fts_first')
  assert.equal(chooseEvidencePlan({ hasSource: true, indexRowsCapped: 4, forcePlan: 'fts_first' }).strategy, 'fts_first')
})

test('T06-2: differential equivalence across bucket sizes 1/4/16/64/256, cap 16/80 edges, 110 cross-version ties, prefix collisions, rev-1 sole anchor, and legacy provenance', { timeout: 60000 }, t => {
  const dir = mkdtempSync(join(tmpdir(), 'memex-t06-diff-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LocalStoreCore({ root: dir, capacityTokens: 100_000_000 })
  try {
    // 1. Buckets of sizes 1, 4, 16, 64, 256
    for (const bucketSize of [1, 4, 16, 64, 256]) {
      const src = `src://bucket/${bucketSize}`
      for (let i = 0; i < bucketSize; i += 1) {
        store.write({
          id: `rec-b${bucketSize}-${String(i).padStart(4, '0')}`,
          kind: i % 2 === 0 ? 'fact' : 'decision',
          status: i % 7 === 0 && i > 0 ? 'superseded' : 'active',
          workspaceKey: 'ws-main',
          scope: 'workspace',
          title: i === bucketSize - 1
            ? `Target needle ticket-42 for bucket ${bucketSize}`
            : i === 0 && bucketSize > 1
              ? `Prefix collision ticket-421 distractor ${bucketSize}`
              : `Routine operational telemetry entry ${i} in bucket ${bucketSize}`,
          summary: `Summary for entry ${i} rev-${(i % 3) + 1}`,
          body: i === bucketSize - 1
            ? `Exact quote "verified-needle-${bucketSize}" for ticket-42 with rev-1 marker.`
            : `Bulk body ${i} for ticket-421 with rev-1 marker.`,
          createdAt: 1_700_000_000_000 + i,
          provenance: {
            evidence: {
              source: src,
              version: `v${(i % 4) + 1}`,
              observedAt: '2026-01-01T00:00:00.000Z',
              ...(i % 11 === 0 && i > 0 ? { validUntil: '2026-02-01T00:00:00.000Z' } : {}),
            },
          },
        })
      }
    }

    // 2. 110 equal-rank cross-version ties (> cap=80)
    for (let i = 0; i < 110; i += 1) {
      store.write({
        id: `rec-tie-${String(i).padStart(4, '0')}`,
        kind: 'fact',
        status: 'active',
        workspaceKey: 'ws-main',
        scope: 'workspace',
        title: 'Uniform tie check title',
        summary: 'Identical lexical density tie check',
        body: 'Identical tie body payload for cross version rowid ordering.',
        createdAt: 1_700_100_000_000,
        provenance: { evidence: { source: 'src://ties/110', version: `v${(i % 5) + 1}` } },
      })
    }

        // 4. Synthetic hash collision in record_terms + foreign-workspace rev-1 flood
    const collided = store.write({
      id: 'rec-hash-collision-fake',
      kind: 'fact',
      workspaceKey: 'ws-main',
      scope: 'workspace',
      title: 'Unrelated document with synthetic hash collision',
      summary: 'No matching identifier in text',
      body: 'Plain text without target identifier.',
      provenance: { evidence: { source: 'src://bucket/64', version: 'v1' } },
    })
    store.database().prepare('INSERT OR IGNORE INTO record_terms (record_id, term_hash) VALUES (?, ?)').run(collided.id, fnv1a32('ticket-42'))
    for (let j = 0; j < 200; j += 1) {
      store.write({
        id: `rec-foreign-flood-${j}`,
        kind: 'fact',
        workspaceKey: 'ws-foreign-flood',
        scope: 'workspace',
        title: `Foreign rev-1 flood ${j}`,
        summary: 'rev-1',
        body: 'rev-1 ticket-42 foreign payload',
        provenance: { evidence: { source: 'src://bucket/16', version: 'v1' } },
      })
    }

    // 3. Malformed legacy provenance record
    const legacy = store.write({
      id: 'rec-legacy-malformed',
      kind: 'fact',
      workspaceKey: 'ws-main',
      scope: 'workspace',
      title: 'Legacy malformed provenance entry',
      summary: 'Legacy card',
      body: 'Legacy body content',
    })
    store.database().prepare('UPDATE records SET provenance_json = ? WHERE id = ?').run('{not-json', legacy.id)
    writeFileSync(legacy.path, readFileSync(legacy.path, 'utf8').replace(/^provenance: .*$/m, 'provenance: {not-json'))

    const testCases = [
      // Title branch across small & large buckets
      { query: 'Target needle', source: 'src://bucket/4', limit: 2 },
      { query: 'Target needle', source: 'src://bucket/256', limit: 2 },
      // Ranked fallback (body-only phrase/term miss on title) across small & large buckets, cap=16 (limit=2) & cap=80 (limit=10)
      { query: '"verified-needle-16" telemetry', source: 'src://bucket/16', limit: 2 },
      { query: '"verified-needle-256" telemetry', source: 'src://bucket/256', limit: 2 },
      { query: '"verified-needle-256" telemetry', source: 'src://bucket/256', limit: 10 },
      // Prefix collision ticket-42 vs ticket-421
      { query: 'ticket-42', source: 'src://bucket/64', limit: 5 },
      { query: 'ticket-42', source: 'src://bucket/256', limit: 5 },
      // Sole high-frequency anchor rev-1
      { query: 'rev-1', source: 'src://bucket/16', limit: 5 },
      { query: 'rev-1', source: 'src://bucket/256', limit: 5 },
      // Kind + status + version + asOf combinations
      { query: 'telemetry entry', source: 'src://bucket/256', kind: 'fact', status: 'active', version: 'v2', asOfIso: '2026-06-01T00:00:00.000Z', limit: 5 },
      // 110 equal-rank cross-version ties (> cap=80)
      { query: 'payload ordering', source: 'src://ties/110', limit: 10 },
    ]

    for (const tc of testCases) {
      const ref = referenceV066EvidenceSearch(store, { ...tc, workspaceKey: 'ws-main', scopes: ['workspace'] })
      for (const mode of ['auto', 'source_first', 'fts_first']) {
        const trace = {}
        const res = store.search({
          ...tc,
          workspaceKey: 'ws-main',
          scopes: ['workspace'],
          evidenceSearch: true,
          ...(mode === 'auto' ? {} : { _forceEvidencePlan: mode }),
          _planTrace: trace,
        })
        assert.deepEqual(res.hits.map((h) => h.id), ref.hitIds, `Final hits mismatch on mode=${mode} case=${JSON.stringify(tc)}`)
        assert.deepEqual(trace.candidateIdsStage1, ref.candidateIdsStage1, `Stage1 candidates mismatch on mode=${mode} case=${JSON.stringify(tc)}`)
        if (ref.candidateIdsStage2 !== null) {
          assert.deepEqual(trace.candidateIdsStage2, ref.candidateIdsStage2, `Stage2 candidates mismatch on mode=${mode} case=${JSON.stringify(tc)}`)
        }
      }
    }
  } finally {
    store.close()
  }
})

test('T06-3: 4096-row bucket with 99% expired/superseded or sparse session bounds index probe to <=33 rows and selects fts_first', t => {
  const dir = mkdtempSync(join(tmpdir(), 'memex-t06-4k-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = new LocalStoreCore({ root: dir, capacityTokens: 500_000_000 })
  try {
    const db = store.database()
    db.exec('BEGIN IMMEDIATE')
    const insRec = db.prepare(`
      INSERT INTO records (id, workspace_key, workspace, scope, session_id, kind, title, summary, use_when, tags_json, links_json, provenance_json, path, tokens, bytes, trust, status, created_at, updated_at, cold, abstract, terms_indexed, revision)
      VALUES (?, 'ws-4k', '', ?, ?, 'fact', ?, ?, '', '{}', '{}', ?, ?, 20, 80, 'trusted', ?, ?, ?, 1, ?, 1, 1)
    `)
    const insFts = db.prepare('INSERT INTO records_fts (rowid, title, summary, use_when, tags, abstract) VALUES (?, ?, ?, ?, ?, ?)')
    for (let i = 0; i < 4096; i += 1) {
      const id = `rec-4k-${String(i).padStart(5, '0')}`
      const isTarget = i === 4095
      const status = isTarget ? 'active' : (i % 2 === 0 ? 'superseded' : 'active')
      const scope = isTarget ? 'session' : (i % 3 === 0 ? 'session' : 'workspace')
      const sessionId = isTarget ? 'target-sess' : (scope === 'session' ? 'other-sess' : '')
      const prov = JSON.stringify({
        evidence: {
          source: 'src://huge/4096',
          version: 'v1',
          observedAt: '2025-01-01T00:00:00.000Z',
          ...(isTarget ? {} : { validUntil: '2025-06-01T00:00:00.000Z' }),
        },
      })
      const title = isTarget ? 'Unique Quartz Sentinel needle' : `Expired bulk item ${i}`
      const summary = isTarget ? 'Active sparse session needle' : `Historical note ${i}`
      const dummyPath = join(dir, 'records', `${id}.md`)
      const r = insRec.run(id, scope, sessionId, title, summary, prov, dummyPath, status, 1_700_000_000_000 + i, 1_700_000_000_000 + i, summary)
      insFts.run(r.lastInsertRowid, title, summary, '', '', summary)
    }
    db.exec('COMMIT')

    const trace = {}
    const res = store.search({
      query: 'Unique Quartz Sentinel needle',
      source: 'src://huge/4096',
      workspaceKey: 'ws-4k',
      scopes: ['workspace', 'session'],
      sessionId: 'target-sess',
      asOfIso: '2026-12-06T00:00:00.000Z',
      evidenceSearch: true,
      limit: 5,
      _planTrace: trace,
    })
    assert.equal(trace.plan.strategy, 'fts_first')
    assert.equal(trace.plan.indexRowsCapped, DEFAULT_PLAN_CALIBRATION.sourceFirstMaxRows + 1)
    assert.deepEqual(res.hits.map((h) => h.id), ['rec-4k-04095'])
  } finally {
    store.close()
  }
})
