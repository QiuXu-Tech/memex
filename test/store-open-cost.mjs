import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { AgentMemory } from '../packages/memex-core/lib/engine.js'
import { LocalStoreCore, renderRecordFile } from '../packages/memex-core/lib/store.js'

function makeRoot() {
  return mkdtempSync(join(tmpdir(), 'memex-open-cost-'))
}

function assertReceiptShape(receipt) {
  assert.ok(receipt && typeof receipt === 'object', 'lastOpenReceipt must exist')
  for (const key of ['recoveryMs', 'migrationMs', 'maintenanceMs', 'readyMs']) {
    assert.equal(typeof receipt[key], 'number', `${key} must be numeric`)
    assert.ok(Number.isFinite(receipt[key]) && receipt[key] >= 0, `${key} must be non-negative`)
  }
  assert.ok(Number.isSafeInteger(receipt.writesDuringOpen) && receipt.writesDuringOpen >= 0)
  assert.equal(typeof receipt.fastPath, 'boolean')
}

test('T08: healthy store and AgentMemory reopen take fast path with zero SQLite writes', () => {
  const dir = makeRoot()
  try {
    const first = new LocalStoreCore({ root: dir, capacityTokens: 1_000_000 })
    first.write({
      id: 'mem_healthy_1',
      kind: 'fact',
      title: 'Healthy schema check',
      summary: 'Healthy schema fast path fixture',
      body: 'Endpoint port-9443 handles internal TLS health checks.',
      workspaceKey: 'ws_open',
      scope: 'workspace',
      provenance: { evidence: { source: 'doc://ops/health', version: 'rev-1' } },
    })
    first.archiveCold('mem_healthy_1')
    assertReceiptShape(first.lastOpenReceipt)
    assert.equal(first.lastOpenReceipt.fastPath, false, 'initial creation must run full setup')
    assert.ok(first.lastOpenReceipt.writesDuringOpen > 0)
    first.close()

    const second = new LocalStoreCore({ root: dir, capacityTokens: 1_000_000 })
    second.database()
    assertReceiptShape(second.lastOpenReceipt)
    assert.equal(second.lastOpenReceipt.fastPath, true, 'healthy reopen should use verified fast path')
    assert.equal(second.lastOpenReceipt.writesDuringOpen, 0, 'healthy reopen must not write to SQLite')
    const hit = second.search({ workspaceKey: 'ws_open', scopes: ['workspace'], query: 'port-9443', evidenceSearch: true })
    assert.equal(hit.hits[0]?.id, 'mem_healthy_1')
    second.close()

    // AgentMemory reopen with an already-enabled session must also avoid redundant session_settings writes
    const mem1 = new AgentMemory({ root: dir, cwd: dir, sessionId: 'sess-fixed', levels: ['l2', 'l3'] })
    mem1.close()

    const rawBefore = new DatabaseSync(join(dir, 'index.db'))
    const updatedBefore = rawBefore.prepare('SELECT updated_at FROM session_settings WHERE session_id = ?').get('sess-fixed')?.updated_at
    rawBefore.close()
    assert.ok(Number.isSafeInteger(updatedBefore))

    const mem2 = new AgentMemory({ root: dir, cwd: dir, sessionId: 'sess-fixed', levels: ['l2', 'l3'] })
    assertReceiptShape(mem2.openReceipt)
    assert.equal(mem2.openReceipt.fastPath, true)
    assert.equal(mem2.openReceipt.writesDuringOpen, 0)
    assert.deepEqual(mem2.levels, { l2: true, l3: true })
    mem2.close()

    const rawAfter = new DatabaseSync(join(dir, 'index.db'))
    const updatedAfter = rawAfter.prepare('SELECT updated_at FROM session_settings WHERE session_id = ?').get('sess-fixed')?.updated_at
    rawAfter.close()
    assert.equal(updatedAfter, updatedBefore, 'reusing already-enabled sticky levels within fresh TTL must not rewrite session_settings')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T08: legacy schema migration, missing index repair, and crash recovery never skip required work', () => {
  const dir = makeRoot()
  try {
    // 1. Construct a legacy pre-v2 database with body-indexed FTS, mode-only session_settings, and unindexed cold record
    mkdirSync(join(dir, 'cold', 'ws_leg'), { recursive: true, mode: 0o700 })
    mkdirSync(join(dir, 'records', 'ws_leg'), { recursive: true, mode: 0o700 })
    const coldPath = join(dir, 'cold', 'ws_leg', 'mem_leg_1.md')
    const fileText = renderRecordFile({
      id: 'mem_leg_1',
      kind: 'decision',
      scope: 'workspace',
      workspace: dir,
      workspaceKey: 'ws_leg',
      sessionId: '',
      title: 'Legacy migration decision',
      summary: 'Legacy migration summary',
      useWhen: '',
      status: 'active',
      trust: 'trusted',
      tokens: 20,
      tags: {},
      links: {},
      provenance: { evidence: { source: 'doc://legacy/spec', version: 'v1' } },
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      body: 'Legacy cold anchor TOKEN_LEG_8821 must be backfilled on open.',
    })
    writeFileSync(coldPath, fileText, { mode: 0o600 })
    const bodyShaBefore = createHash('sha256').update(readFileSync(coldPath)).digest('hex')

    const legacyDb = new DatabaseSync(join(dir, 'index.db'))
    legacyDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA user_version = 0;
      CREATE TABLE records (
        id TEXT PRIMARY KEY,
        workspace_key TEXT NOT NULL,
        workspace TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL DEFAULT 'workspace',
        session_id TEXT NOT NULL DEFAULT '',
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        use_when TEXT NOT NULL DEFAULT '',
        tags_json TEXT NOT NULL DEFAULT '{}',
        links_json TEXT NOT NULL DEFAULT '{}',
        provenance_json TEXT NOT NULL DEFAULT '{}',
        path TEXT NOT NULL,
        tokens INTEGER NOT NULL DEFAULT 1,
        bytes INTEGER NOT NULL DEFAULT 0,
        trust TEXT NOT NULL DEFAULT 'trusted',
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        read_count INTEGER NOT NULL DEFAULT 0,
        last_read_at INTEGER,
        cold INTEGER NOT NULL DEFAULT 1
      );
      CREATE VIRTUAL TABLE records_fts USING fts5(title, summary, use_when, tags, body, tokenize = 'trigram');
      CREATE TABLE session_settings (
        session_id TEXT PRIMARY KEY,
        mode TEXT NOT NULL DEFAULT 'off',
        updated_at INTEGER NOT NULL
      );
    `)
    legacyDb.prepare(`
      INSERT INTO records (id, workspace_key, kind, title, summary, provenance_json, path, tokens, bytes, created_at, updated_at, cold)
      VALUES ('mem_leg_1', 'ws_leg', 'decision', 'Legacy migration decision', 'Legacy migration summary', ?, ?, 20, ?, 1700000000000, 1700000000000, 1)
    `).run(JSON.stringify({ evidence: { source: 'doc://legacy/spec', version: 'v1' } }), coldPath, Buffer.byteLength(fileText))
    legacyDb.prepare("INSERT INTO session_settings (session_id, mode, updated_at) VALUES ('leg-sess', 'workspace', ?)").run(Date.now())
    legacyDb.close()

    const migrated = new LocalStoreCore({ root: dir, capacityTokens: 1_000_000 })
    migrated.database()
    assert.equal(migrated.lastOpenReceipt.fastPath, false, 'legacy DB must run full migration')
    assert.ok(migrated.lastOpenReceipt.writesDuringOpen > 0)
    assert.deepEqual(migrated.getLevels('leg-sess'), { l2: false, l3: true })
    const legHits = migrated.search({ workspaceKey: 'ws_leg', scopes: ['workspace'], query: 'TOKEN_LEG_8821', evidenceSearch: true })
    assert.equal(legHits.hits[0]?.id, 'mem_leg_1')
    assert.equal(createHash('sha256').update(readFileSync(coldPath)).digest('hex'), bodyShaBefore)
    migrated.close()

    // 2. Drop a required index on an already migrated DB -> reopen must detect and repair it
    const rawDrop = new DatabaseSync(join(dir, 'index.db'))
    rawDrop.exec('DROP INDEX records_evidence_source_index')
    rawDrop.close()

    const repaired = new LocalStoreCore({ root: dir, capacityTokens: 1_000_000 })
    repaired.database()
    assert.equal(repaired.lastOpenReceipt.fastPath, false, 'missing index must invalidate fast path and repair schema')
    assert.ok(repaired.lastOpenReceipt.writesDuringOpen > 0)
    const idxRow = repaired.database().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'records_evidence_source_index'").get()
    assert.equal(idxRow?.name, 'records_evidence_source_index')
    repaired.close()

    // Subsequent reopen is healthy again
    const healthyAgain = new LocalStoreCore({ root: dir, capacityTokens: 1_000_000 })
    healthyAgain.database()
    assert.equal(healthyAgain.lastOpenReceipt.fastPath, true)
    assert.equal(healthyAgain.lastOpenReceipt.writesDuringOpen, 0)
    healthyAgain.close()

    // 3. Simulated interrupted file transaction on a healthy schema MUST still run recoverOnOpen
    const opId = randomUUID()
    const txDir = join(dir, '.file-transactions', opId)
    mkdirSync(txDir, { recursive: true, mode: 0o700 })
    const stagePath = join(txDir, 'stage.md')
    const targetPath = join(dir, 'records', 'ws_leg', 'mem_uncommitted.md')
    writeFileSync(stagePath, 'uncommitted staged content\n', { mode: 0o600 })
    writeFileSync(join(txDir, 'manifest.json'), JSON.stringify({
      version: 1,
      opId,
      kind: 'write',
      id: 'mem_uncommitted',
      oldPath: null,
      oldHash: null,
      newPath: targetPath,
      ownedTarget: false,
    }) + '\n', { mode: 0o600 })

    const recovered = new LocalStoreCore({ root: dir, capacityTokens: 1_000_000 })
    recovered.database()
    assert.ok(recovered.lastOpenReceipt.writesDuringOpen > 0, 'crash recovery must take write lock and record write')
    assert.ok(existsSync(join(dir, '.file-recovery', opId, 'uncommitted-stage.md')), 'uncommitted stage file must be preserved')
    assert.equal(readdirSync(join(dir, '.file-transactions')).length, 0)
    recovered.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T08: reader open succeeds without SQLITE_BUSY while another connection holds BEGIN IMMEDIATE', () => {
  const dir = makeRoot()
  try {
    const setup = new LocalStoreCore({ root: dir, capacityTokens: 1_000_000 })
    setup.write({
      id: 'mem_concurrent_1',
      kind: 'fact',
      title: 'Writer contention fixture',
      summary: 'Concurrent reader open while writer holds transaction',
      body: 'Service timeout-4500ms is active under load.',
      workspaceKey: 'ws_conc',
      scope: 'workspace',
      provenance: { evidence: { source: 'doc://ops/timeout', version: 'rev-2' } },
    })
    setup.close()

    const writerDb = new DatabaseSync(join(dir, 'index.db'))
    writerDb.exec('PRAGMA journal_mode = WAL')
    writerDb.exec('BEGIN IMMEDIATE')
    try {
      const reader = new LocalStoreCore({ root: dir, capacityTokens: 1_000_000, busyTimeoutMs: 120 })
      try {
        const res = reader.search({
          workspaceKey: 'ws_conc',
          scopes: ['workspace'],
          source: 'doc://ops/timeout',
          query: 'timeout-4500ms',
          evidenceSearch: true,
        })
        assert.equal(res.hits[0]?.id, 'mem_concurrent_1')
        assert.equal(reader.lastOpenReceipt.fastPath, true)
        assert.equal(reader.lastOpenReceipt.writesDuringOpen, 0)
      } finally {
        reader.close()
      }
    } finally {
      writerDb.exec('ROLLBACK')
      writerDb.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
