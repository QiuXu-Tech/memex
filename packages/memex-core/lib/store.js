/**
 * Filesystem + SQLite storage core for `@qiuxu/memex` and agent adapters.
 *
 * One record is one human-readable markdown file with JSON-in-YAML
 * frontmatter; SQLite holds the queryable projection, FTS5 index, canonical
 * context events and archive markers. Both the files and matching database
 * are needed for a complete backup.
 *
 * All methods are synchronous against SQLite except the file reads/writes that
 * wrap them; the service exposes them behind promises for the seam.
 *
 * @module @qiuxu/memex-core/store
 */
import { DatabaseSync } from 'node:sqlite'
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { canonicalContextEvent, checksumContextEvent } from './context-events.js'
import { chooseEvidencePlan, DEFAULT_PLAN_CALIBRATION } from './evidence-query-plan.js'
import { normalizeEpistemicProvenance } from './epistemic-contract.js'
import { recoverOnOpen, withFileTransaction } from './file-transactions.js'
import { acquireStoreLease, storeCoordinationRoot } from './store-lease.js'
import {
  MEMORY_KINDS, MEMORY_STATUSES, MEMORY_TRUST, MEMORY_TEXT_LIMITS,
  MEMORY_LEVELS, MEMORY_MODES, MEMORY_SCOPES, MEMORY_LEVEL_SCOPE, memoryCaptureScope, memoryLevelsFromRow, memoryVisibleScopes,
  archiveRecordId, clipText, estimateTokens, memoryQueryTerms, normalizeMemoryEvidence, DEFAULT_RERANK_WEIGHTS,
} from '../index.js'

/** Bounded prompt-free abstract of a raw body, used for cold-tier search. */
function abstractOfBody(body) {
  return clipText(String(body ?? '').replace(/\s+/g, ' ').trim(), 1000)
}

// ── Body term index: exact, cheap hot-body rescue ────────────────────────────
//
// Card legs only index title/summary/useWhen/tags/abstract. A fact that lives
// only in a record body is otherwise invisible when card matches fill the
// candidate limit. Identifier-like tokens (digits, hyphens, underscores,
// paths, versions) and bare numbers are indexed into `record_terms`
// (record_id, term_hash) from the body **and the card fields**. Those are what
// the body/cold rescues key on — the token set stays small (a few rows per
// record, DB stays small), while a query that has such an anchor can rank
// candidates exactly with one indexed GROUP BY. Natural-language-only facts
// without any number/identifier still rely on card summaries / memory_grep.

const BODY_TERM_LIMIT = 2000
// Query scaffolding words should not count toward cold natural-language
// coverage; otherwise "what did we decide..." can never look "fully covered".
const CONTENT_STOPWORDS = new Set(['what', 'did', 'does', 'do', 'we', 'you', 'i', 'the', 'a', 'an', 'about', 'was', 'were', 'is', 'are', 'be', 'been', 'of', 'to', 'for', 'in', 'on', 'with', 'which', 'that', 'this', 'it', 'how', 'when', 'where', 'who', 'why', 'and', 'or', 'not', 'no', 'yes', 'way', 'go', 'went'])
const BODY_TERM_CHARS = 262_144

/** FNV-1a 32-bit hash (deterministic, dependency-free). */
function fnv1a32(text) {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/** Whether a body token is identifier-like enough to index for rescue. */
function isIdentifierToken(token) {
  return /[0-9]/.test(token) || /[-_./:]/.test(token)
}

/** Bounded **identifier-like** token set for one body (term-index rows). */
function bodyTokens(body) {
  const text = String(body ?? '').slice(0, BODY_TERM_CHARS)
  const tokens = new Set()
  for (const match of text.matchAll(/[A-Za-z][A-Za-z0-9_.:/-]{1,}/g)) {
    const token = match[0].toLowerCase()
    if (!isIdentifierToken(token)) continue
    tokens.add(token)
    if (tokens.size >= BODY_TERM_LIMIT) return tokens
  }
  // Bare turn/step numbers (“turn 25”, “step 3”) are the natural-language
  // anchors users actually type; index them exactly as tokens.
  for (const match of text.matchAll(/\b\d{1,6}\b/g)) {
    tokens.add(match[0])
    if (tokens.size >= BODY_TERM_LIMIT) return tokens
  }
  return tokens
}

/** The term hashes to index for one body. */
function bodyTermHashes(body) {
  return [...bodyTokens(body)].map((term) => fnv1a32(term))
}

const DB_FILE = 'index.db'

const REQUIRED_SCHEMA_TABLES = [
  'records', 'record_terms', 'index_metadata', 'context_events',
  'records_fts', 'archived_compactions', 'l1_evictions', 'compression_runs', 'session_settings',
]
const REQUIRED_SCHEMA_INDEXES = [
  'records_ws_index', 'records_scope_index', 'records_evidence_source_index',
  'record_terms_hash', 'context_events_record', 'records_cold_probe', 'records_unindexed_probe',
  'records_ws_revision_index', 'records_coordination_topic_index',
]

function isSqliteBusyError(error) {
  const msg = String(error?.message ?? '')
  return error?.errcode === 5 || error?.errcode === 6 || /database is locked|SQLITE_BUSY/i.test(msg)
}

function isHealthySchemaV067(db) {
  const objects = db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index')").all()
  const tables = new Set()
  const indexes = new Set()
  for (const row of objects) {
    if (row.type === 'table') tables.add(row.name)
    else if (row.type === 'index') indexes.add(row.name)
  }
  if (REQUIRED_SCHEMA_TABLES.some((name) => !tables.has(name))) return false
  if (REQUIRED_SCHEMA_INDEXES.some((name) => !indexes.has(name))) return false
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0) < 2) return false

  const metaRows = db.prepare("SELECT name, version FROM index_metadata WHERE name IN ('fts', 'schema_v067')").all()
  const meta = new Map(metaRows.map((r) => [r.name, Number(r.version)]))
  if (meta.get('fts') !== 1 || meta.get('schema_v067') !== 1) return false

  const recCols = new Set(db.prepare('PRAGMA table_info(records)').all().map((r) => r.name))
  for (const col of ['cold', 'abstract', 'terms_indexed', 'revision']) {
    if (!recCols.has(col)) return false
  }
  const ftsCols = db.prepare('PRAGMA table_info(records_fts)').all().map((r) => r.name)
  const expectedFts = ['title', 'summary', 'use_when', 'tags', 'abstract']
  if (ftsCols.length !== expectedFts.length || expectedFts.some((c, i) => ftsCols[i] !== c)) return false

  const sessCols = new Set(db.prepare('PRAGMA table_info(session_settings)').all().map((r) => r.name))
  if (!sessCols.has('l2') || !sessCols.has('l3')) return false

  const evtCols = new Set(db.prepare('PRAGMA table_info(context_events)').all().map((r) => r.name))
  if (!evtCols.has('block_index')) return false

  const compCols = new Set(db.prepare('PRAGMA table_info(compression_runs)').all().map((r) => r.name))
  if (!compCols.has('attempts_json')) return false

  if (db.prepare('SELECT 1 FROM records WHERE terms_indexed = 0 LIMIT 1').get() !== undefined) return false
  return true
}

const RECORDS_DIR = 'records'

function evidenceField(key, provenance = 'provenance_json') {
  return `CASE WHEN json_valid(${provenance}) THEN json_extract(${provenance}, '$.evidence.${key}') ELSE NULL END`
}

/** Keep SQLite's raw event data private even when the configured root already exists. */
function preparePrivateDatabase(path) {
  if (process.platform === 'win32') return
  try { closeSync(openSync(path, 'wx', 0o600)) } catch (error) { if (error?.code !== 'EEXIST') throw error }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const file = path + suffix
    try {
      const stat = statSync(file)
      if (!stat.isFile()) throw new Error(`memory: database path is not a regular file: ${file}`)
      if ((stat.mode & 0o077) !== 0) chmodSync(file, stat.mode & ~0o077)
    } catch (error) {
      if (suffix && error?.code === 'ENOENT') continue
      throw error
    }
  }
}

/** Detect surviving store data before creating a new, empty index. */
function hasFiles(path) {
  if (!existsSync(path)) return false
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (hasFiles(join(path, entry.name))) return true
    } else return true
  }
  return false
}

/** JSON.stringify that survives a circular argv-like object. */
function safeJson(value, fallback = '{}') {
  try {
    return JSON.stringify(value ?? {})
  } catch {
    return fallback
  }
}

/** Serialize one frontmatter scalar: JSON strings are valid YAML scalars. */
function fm(key, value) {
  return `${key}: ${JSON.stringify(value)}`
}

/** Render the on-disk markdown file for one record. */
export function renderRecordFile(record) {
  const front = [
    '---',
    fm('id', record.id),
    fm('kind', record.kind),
    fm('scope', record.scope),
    fm('workspace', record.workspace ?? ''),
    fm('workspace_key', record.workspaceKey ?? ''),
    fm('session_id', record.sessionId ?? ''),
    fm('title', record.title),
    fm('use_when', record.useWhen),
    fm('status', record.status),
    fm('trust', record.trust),
    fm('tokens', record.tokens),
    `tags: ${safeJson(record.tags)}`,
    `links: ${safeJson(record.links)}`,
    `provenance: ${safeJson(record.provenance)}`,
    fm('created_at', record.createdAt),
    fm('updated_at', record.updatedAt),
    '---',
    '',
  ].join('\n')
  return `${front}${record.body ?? ''}\n`
}

/** Parse the body out of a stored record file, tolerating user edits to the frontmatter. */
export function recordBodyFromFile(fileText) {
  if (!fileText.startsWith('---\n')) return fileText
  const end = fileText.indexOf('\n---\n', 4)
  if (end < 0) return fileText
  // `renderRecordFile` terminates the file with one newline; strip exactly that
  // terminator so a write→read round-trip returns the body that was written.
  const body = fileText.slice(end + 5)
  return body.endsWith('\n') ? body.slice(0, -1) : body
}

/** Render a snippet around the first match of a literal query, or the head of the text. */
function makeSnippet(text, query, max = 180) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!value) return ''
  const needle = String(query ?? '').trim()
  const at = needle.length >= 2 ? value.toLowerCase().indexOf(needle.toLowerCase()) : -1
  if (at < 0) return clipText(value, max)
  const start = Math.max(0, at - Math.floor(max / 3))
  return `${start > 0 ? '…' : ''}${clipText(value.slice(start), max)}`
}

/**
 * The concrete storage core. One instance serves every workspace; records are
 * partitioned by `workspaceKey` so a single FTS index can answer both
 * workspace-scoped and (later) cross-workspace queries.
 */
export class LocalStoreCore {
  #searchConnection
  #searchStatements = new Map()

  /**
   * @param {object} options - Storage options.
   * @param {string} options.root - Absolute memory root directory.
   * @param {number} options.capacityTokens - Soft capacity target of the workspace-shared pool.
   * @param {number} [options.sessionCapacityTokens] - Soft capacity target of one session-private pool.
   * @param {{l2?: boolean, l3?: boolean}} [options.defaultLevels] - Levels for sessions without a stored choice.
   * @param {() => {warn: (message: string) => void} | undefined} [options.logger] - Lazy logger accessor.
   */
  constructor(options) {
    this.root = options.root
    this.capacityTokens = options.capacityTokens
    this.sessionCapacityTokens = options.sessionCapacityTokens ?? 10_000_000
    this.defaultLevels = { l2: options.defaultLevels?.l2 === true, l3: options.defaultLevels?.l3 === true }
    this.settingsTtlMs = Number.isSafeInteger(options.settingsTtlMs) ? options.settingsTtlMs : 90 * 24 * 60 * 60 * 1000
    this.busyTimeoutMs = Number.isSafeInteger(options.busyTimeoutMs) && options.busyTimeoutMs >= 0 ? options.busyTimeoutMs : 5000
    this.logger = options.logger
    this.db = undefined
    this.ready = false
    this.lastOpenReceipt = undefined
  }

  /** Lazily create the root, records tree and database. */
  ensure() {
    if (existsSync(storeCoordinationRoot(this.root) + '.restore-lock')) throw new Error('memory: restore in progress; stop clients and complete restore recovery before opening')
    if (this.ready) {
      const current = statSync(join(this.root, DB_FILE))
      if (current.dev !== this.databaseIdentity.dev || current.ino !== this.databaseIdentity.ino) throw new Error('memory: database was replaced; close and reopen the store')
      return this
    }
    const release = acquireStoreLease(this.root)
    try {
      if (existsSync(storeCoordinationRoot(this.root) + '.restore-lock')) throw new Error('memory: restore in progress; complete restore recovery before opening')
      const result = this.openDatabase()
      this.releaseStoreLease = release
      return result
    } catch (error) {
      release()
      throw error
    }
  }

  /** Open under a lifetime shared lease, excluding directory replacement. */
  openDatabase() {
    const openT0 = performance.now()
    let recoveryMs = 0
    let migrationMs = 0
    let maintenanceMs = 0
    let writesDuringOpen = 0
    let fastPath = false
    if (!existsSync(join(this.root, DB_FILE)) && [RECORDS_DIR, 'cold', '.file-transactions', '.file-recovery'].some((name) => hasFiles(join(this.root, name)))) {
      throw new Error('memory: index is missing while archive files exist; restore the matching database backup before opening the store')
    }
    const dbExisted = existsSync(join(this.root, DB_FILE))
    mkdirSync(join(this.root, RECORDS_DIR), { recursive: true, mode: 0o700 })
    const databasePath = join(this.root, DB_FILE)
    preparePrivateDatabase(databasePath)
    const db = new DatabaseSync(databasePath)
    db.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs}`)
    const currentJournal = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode ?? '').toLowerCase()
    if (currentJournal !== 'wal') {
      db.exec('PRAGMA journal_mode = WAL')
      writesDuringOpen += 1
    }
    db.exec('PRAGMA synchronous = NORMAL')

    // Crash recovery always runs before fast-path or migration checks when journals exist.
    const recT0 = performance.now()
    try {
      if (recoverOnOpen(this.root, db)) writesDuringOpen += 1
    } catch (error) {
      try { db.close() } catch {}
      throw error
    }
    recoveryMs += performance.now() - recT0

    const checkT0 = performance.now()
    if (dbExisted && isHealthySchemaV067(db)) {
      fastPath = true
      migrationMs += performance.now() - checkT0
    } else {
      try {
        db.exec(`
          CREATE TABLE IF NOT EXISTS records (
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
            cold INTEGER NOT NULL DEFAULT 0,
            abstract TEXT NOT NULL DEFAULT ''
          );
          CREATE INDEX IF NOT EXISTS records_ws_index ON records(workspace_key, kind, status, updated_at);
          CREATE INDEX IF NOT EXISTS records_scope_index ON records(workspace_key, scope, session_id, updated_at);
          CREATE INDEX IF NOT EXISTS records_evidence_source_index
            ON records(${evidenceField('source')}, workspace_key, ${evidenceField('version')});
          CREATE TABLE IF NOT EXISTS record_terms (
            record_id TEXT NOT NULL,
            term_hash INTEGER NOT NULL,
            PRIMARY KEY (record_id, term_hash)
          );
          CREATE INDEX IF NOT EXISTS record_terms_hash ON record_terms(term_hash);
          CREATE TABLE IF NOT EXISTS index_metadata (name TEXT PRIMARY KEY, version INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS context_events (
            event_id TEXT PRIMARY KEY,
            record_id TEXT NOT NULL,
            session_id TEXT,
            sequence INTEGER NOT NULL,
            role TEXT NOT NULL,
            type TEXT NOT NULL,
            content TEXT NOT NULL,
            content_format TEXT NOT NULL,
            tool_name TEXT,
            tool_call_id TEXT,
            tool_arguments TEXT,
            attachments_json TEXT NOT NULL,
            checksum TEXT NOT NULL,
            created_at INTEGER NOT NULL
          );
          CREATE INDEX IF NOT EXISTS context_events_record ON context_events(record_id, sequence);
          CREATE VIRTUAL TABLE IF NOT EXISTS records_fts USING fts5(
            title, summary, use_when, tags, abstract, tokenize = 'trigram'
          );
          CREATE TABLE IF NOT EXISTS archived_compactions (
            session_id TEXT NOT NULL,
            compaction_id TEXT NOT NULL,
            record_id TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (session_id, compaction_id)
          );
          CREATE TABLE IF NOT EXISTS l1_evictions (
            session_id TEXT NOT NULL,
            start_seq INTEGER NOT NULL,
            end_seq INTEGER NOT NULL,
            record_id TEXT NOT NULL,
            shadowed_tokens INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (session_id, start_seq, end_seq)
          );
          CREATE TABLE IF NOT EXISTS compression_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL DEFAULT '',
            level TEXT NOT NULL,
            strategy TEXT NOT NULL,
            before_hot INTEGER NOT NULL,
            after_hot INTEGER NOT NULL,
            cold_moved INTEGER NOT NULL,
            digests INTEGER NOT NULL,
            llm_calls INTEGER NOT NULL,
            errors TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS session_settings (
            session_id TEXT PRIMARY KEY,
            mode TEXT NOT NULL DEFAULT 'off',
            l2 INTEGER NOT NULL DEFAULT 0,
            l3 INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL
          );
        `)
        writesDuringOpen += 1
      } catch (error) {
        try { db.close() } catch {}
        throw error
      }

      // Re-run journal check in case newly created tables allow resolving pending file transactions.
      const recT1 = performance.now()
      try {
        if (recoverOnOpen(this.root, db)) writesDuringOpen += 1
      } catch (error) {
        try { db.close() } catch {}
        throw error
      }
      recoveryMs += performance.now() - recT1

      db.exec('BEGIN IMMEDIATE')
      writesDuringOpen += 1
      try {
        const columns = db.prepare('PRAGMA table_info(session_settings)').all().map((row) => row.name)
        if (!columns.includes('l2')) db.exec('ALTER TABLE session_settings ADD COLUMN l2 INTEGER NOT NULL DEFAULT 0')
        if (!columns.includes('l3')) db.exec('ALTER TABLE session_settings ADD COLUMN l3 INTEGER NOT NULL DEFAULT 0')
        db.exec("UPDATE session_settings SET l2 = 1 WHERE l2 = 0 AND l3 = 0 AND mode = 'session'")
        db.exec("UPDATE session_settings SET l3 = 1 WHERE l2 = 0 AND l3 = 0 AND mode = 'workspace'")
        const recordColumns = db.prepare('PRAGMA table_info(records)').all().map((row) => row.name)
        if (!recordColumns.includes('cold')) db.exec('ALTER TABLE records ADD COLUMN cold INTEGER NOT NULL DEFAULT 0')
        db.exec('CREATE INDEX IF NOT EXISTS records_cold_probe ON records(cold) WHERE cold = 1')
        if (!recordColumns.includes('abstract')) db.exec("ALTER TABLE records ADD COLUMN abstract TEXT NOT NULL DEFAULT ''")
        if (!recordColumns.includes('terms_indexed')) db.exec('ALTER TABLE records ADD COLUMN terms_indexed INTEGER NOT NULL DEFAULT 0')
        db.exec('CREATE INDEX IF NOT EXISTS records_unindexed_probe ON records(terms_indexed) WHERE terms_indexed = 0')
        if (!recordColumns.includes('revision')) db.exec('ALTER TABLE records ADD COLUMN revision INTEGER NOT NULL DEFAULT 0')
        db.exec('CREATE INDEX IF NOT EXISTS records_ws_revision_index ON records(workspace_key, scope, revision)')
        db.exec("CREATE INDEX IF NOT EXISTS records_coordination_topic_index ON records(workspace_key, (CASE WHEN json_valid(provenance_json) THEN json_extract(provenance_json, '$.coordination.topicKey') ELSE NULL END), revision) WHERE scope = 'workspace' AND status != 'superseded'")
        const eventColumns = db.prepare('PRAGMA table_info(context_events)').all().map((row) => row.name)
        if (!eventColumns.includes('block_index')) db.exec('ALTER TABLE context_events ADD COLUMN block_index INTEGER')
        const compressionColumns = db.prepare('PRAGMA table_info(compression_runs)').all().map((row) => row.name)
        if (!compressionColumns.includes('attempts_json')) db.exec("ALTER TABLE compression_runs ADD COLUMN attempts_json TEXT NOT NULL DEFAULT '[]'")
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        db.close()
        throw error
      }

      const ftsColumns = db.prepare('PRAGMA table_info(records_fts)').all().map((row) => row.name)
      const desiredFts = ['title', 'summary', 'use_when', 'tags', 'abstract']
      const needsRebuild = ftsColumns.includes('body') || desiredFts.some((column) => !ftsColumns.includes(column))
        || db.prepare("SELECT version FROM index_metadata WHERE name = 'fts'").get()?.version !== 1
      if (needsRebuild) {
        const hadBody = ftsColumns.includes('body')
        db.exec('BEGIN IMMEDIATE')
        writesDuringOpen += 1
        try {
          db.exec('DROP TABLE IF EXISTS records_fts')
          db.exec("CREATE VIRTUAL TABLE records_fts USING fts5(title, summary, use_when, tags, abstract, tokenize = 'trigram')")
          const rows = db.prepare('SELECT rowid, title, summary, use_when, tags_json, abstract FROM records').all()
          const insert = db.prepare('INSERT INTO records_fts (rowid, title, summary, use_when, tags, abstract) VALUES (?, ?, ?, ?, ?, ?)')
          for (const row of rows) insert.run(row.rowid, row.title, row.summary, row.use_when, row.tags_json, row.abstract ?? '')
          db.prepare("INSERT OR REPLACE INTO index_metadata (name, version) VALUES ('fts', 1)").run()
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          db.close()
          throw error
        }
        if (hadBody) {
          try {
            db.exec("INSERT INTO records_fts(records_fts) VALUES('optimize')")
            db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
            db.exec('VACUUM')
            db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
            writesDuringOpen += 1
          } catch {
            // Maintenance is best-effort; the index is already body-less.
          }
        }
      }

      const missingAbstracts = db.prepare("SELECT id, path FROM records WHERE cold = 1 AND abstract = ''").all()
      if (missingAbstracts.length > 0) {
        for (const row of missingAbstracts) {
          try {
            const abstract = abstractOfBody(recordBodyFromFile(readFileSync(row.path, 'utf8')))
            if (abstract.length > 0) {
              db.prepare('UPDATE records SET abstract = ? WHERE id = ?').run(abstract, row.id)
              db.prepare('UPDATE records_fts SET abstract = ? WHERE rowid = (SELECT rowid FROM records WHERE id = ?)').run(abstract, row.id)
              writesDuringOpen += 1
            }
          } catch {
            // Missing file: card fields remain searchable.
          }
        }
      }

      const termIndexVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      if (termIndexVersion < 2) {
        const rows = db.prepare('SELECT id, path, title, summary, use_when, tags_json FROM records').all()
        const insertTerm = db.prepare('INSERT OR IGNORE INTO record_terms (record_id, term_hash) VALUES (?, ?)')
        db.exec('BEGIN IMMEDIATE')
        writesDuringOpen += 1
        try {
          db.exec('DELETE FROM record_terms')
          for (const row of rows) {
            const cardText = `${row.title} ${row.summary} ${row.use_when} ${row.tags_json ?? ''}`
            const hashes = new Set(bodyTermHashes(cardText))
            try {
              for (const hash of bodyTermHashes(recordBodyFromFile(readFileSync(row.path, 'utf8')))) hashes.add(hash)
            } catch {
              // Missing file: card terms still get indexed.
            }
            for (const hash of hashes) insertTerm.run(row.id, hash)
          }
          db.exec('PRAGMA user_version = 2')
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          db.close()
          throw error
        }
      }

      const missingTerms = db.prepare('SELECT id, path, title, summary, use_when, tags_json FROM records WHERE terms_indexed = 0').all()
      if (missingTerms.length > 0) {
        const insertTerm = db.prepare('INSERT OR IGNORE INTO record_terms (record_id, term_hash) VALUES (?, ?)')
        db.exec('BEGIN IMMEDIATE')
        writesDuringOpen += 1
        try {
          for (const row of missingTerms) {
            try {
              const body = recordBodyFromFile(readFileSync(row.path, 'utf8'))
              const card = `${row.title} ${row.summary} ${row.use_when} ${row.tags_json}`
              for (const hash of new Set(bodyTermHashes(body + ' ' + card))) insertTerm.run(row.id, hash)
              db.prepare('UPDATE records SET terms_indexed = 1 WHERE id = ?').run(row.id)
            } catch {
              // Missing file: card fields remain searchable; rescue treats it as empty.
            }
          }
          db.exec('COMMIT')
        } catch (error) {
          db.exec('ROLLBACK')
          db.close()
          throw error
        }
      }

      db.prepare("INSERT OR REPLACE INTO index_metadata (name, version) VALUES ('schema_v067', 1)").run()
      writesDuringOpen += 1
      migrationMs += performance.now() - checkT0
    }

    const maintT0 = performance.now()
    const ttlCutoff = Date.now() - this.settingsTtlMs
    const hasExpiredSettings = db.prepare('SELECT 1 FROM session_settings WHERE updated_at < ? LIMIT 1').get(ttlCutoff) !== undefined
    if (hasExpiredSettings) {
      try {
        const del = db.prepare('DELETE FROM session_settings WHERE updated_at < ?').run(ttlCutoff)
        if (Number(del.changes ?? 0) > 0) writesDuringOpen += 1
      } catch (error) {
        if (!isSqliteBusyError(error)) {
          try { db.close() } catch {}
          throw error
        }
      }
    }
    maintenanceMs += performance.now() - maintT0

    this.db = db
    this.databaseIdentity = statSync(databasePath)
    this.ready = true
    this.lastOpenReceipt = {
      recoveryMs: Number(recoveryMs.toFixed(3)),
      migrationMs: Number(migrationMs.toFixed(3)),
      maintenanceMs: Number(maintenanceMs.toFixed(3)),
      readyMs: Number((performance.now() - openT0).toFixed(3)),
      writesDuringOpen,
      fastPath,
    }
    return this
  }

  /** Close the database; safe to call more than once. */
  close() {
    this.#searchStatements.clear()
    this.#searchConnection = undefined
    try {
      this.db?.close()
    } catch {
      // Closing an already-closed handle is not an error for teardown.
    }
    this.db = undefined
    this.ready = false
    this.releaseStoreLease?.()
    this.releaseStoreLease = undefined
  }

  /** @returns {DatabaseSync} The open database. */
  database() {
    return this.ensure().db
  }

  #prepareSearch(db, sql) {
    if (this.#searchConnection !== db) {
      this.#searchStatements.clear()
      this.#searchConnection = db
    }
    let statement = this.#searchStatements.get(sql)
    if (statement === undefined) {
      statement = db.prepare(sql)
      // Filter shapes and placeholder counts vary. Retain only the latest
      // 32 distinct shapes, and always execute with the caller's parameters.
      if (this.#searchStatements.size === 32) this.#searchStatements.delete(this.#searchStatements.keys().next().value)
      this.#searchStatements.set(sql, statement)
    }
    return statement
  }

  /** Path of one record file. */
  recordPath(workspaceKey, id) {
    return join(this.root, RECORDS_DIR, workspaceKey, `${id}.md`)
  }

  /** Validate and normalize one record input. */
  normalize(input, { deferEvidenceValidation = false } = {}) {
    if (input === null || typeof input !== 'object') throw new TypeError('memory: record must be an object')
    const kind = String(input.kind ?? '')
    if (!MEMORY_KINDS.includes(kind)) throw new TypeError(`memory: unknown record kind "${kind}"`)
    const title = clipText(String(input.title ?? '').trim(), MEMORY_TEXT_LIMITS.title)
    if (title.length === 0) throw new TypeError('memory: record requires a non-empty title')
    const body = String(input.body ?? '')
    if (body.length > MEMORY_TEXT_LIMITS.body) throw new TypeError('memory: record body is too large')
    const status = MEMORY_STATUSES.includes(input.status) ? input.status : 'active'
    const trust = MEMORY_TRUST.includes(input.trust) ? input.trust : 'trusted'
    const scope = MEMORY_SCOPES.includes(input.scope) ? input.scope : 'workspace'
    if (scope === 'session' && (typeof input.sessionId !== 'string' || input.sessionId.length === 0)) {
      throw new TypeError('memory: a session-scoped record requires a non-empty sessionId')
    }
    const workspaceKey = String(input.workspaceKey ?? 'global')
    const provenance = input.provenance !== null && typeof input.provenance === 'object' && !Array.isArray(input.provenance) ? { ...input.provenance } : {}
    if (provenance.evidence !== undefined && !deferEvidenceValidation) provenance.evidence = normalizeMemoryEvidence(provenance.evidence)
    if (provenance.epistemicStatus !== undefined) Object.assign(provenance, normalizeEpistemicProvenance(provenance))
    const now = Date.now()
    return {
      id: typeof input.id === 'string' && input.id.length > 0 ? input.id : `mem_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      workspaceKey,
      workspace: String(input.workspace ?? ''),
      scope,
      sessionId: String(input.sessionId ?? ''),
      kind,
      title,
      summary: clipText(String(input.summary ?? '').trim(), MEMORY_TEXT_LIMITS.summary),
      useWhen: clipText(String(input.useWhen ?? '').trim(), MEMORY_TEXT_LIMITS.useWhen),
      tags: input.tags !== null && typeof input.tags === 'object' && !Array.isArray(input.tags) ? input.tags : {},
      links: input.links !== null && typeof input.links === 'object' && !Array.isArray(input.links) ? input.links : {},
      provenance,
      body,
      tokens: Number.isSafeInteger(input.tokens) && input.tokens > 0 ? input.tokens : estimateTokens(`${title}${body}`),
      trust,
      status,
      createdAt: Number.isSafeInteger(input.createdAt) ? input.createdAt : now,
      updatedAt: now,
    }
  }

  #decorateWriteError(error, recordId) {
    if (error !== null && typeof error === 'object') {
      try {
        if (error.recordId === undefined) error.recordId = recordId
        const suffix = ' (record id ' + recordId + '; inspect before retry)'
        if (typeof error.message === 'string' && !error.message.includes('(record id ')) {
          error.message += suffix
        }
      } catch {}
    }
  }

  #rowByIdInTx(db, id, filter = {}) {
    const { clauses, params } = this.workspaceClause(filter)
    const where = clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : ''
    return this.#prepareSearch(db, `SELECT * FROM records WHERE id = ?${where}`).get(id, ...params)
  }

  #getInTx(db, id, filter = {}) {
    const row = this.#rowByIdInTx(db, id, filter)
    if (row === undefined) return undefined
    try {
      return { ...this.cardFromRow(row), body: recordBodyFromFile(readFileSync(row.path, 'utf8')) }
    } catch (error) {
      throw new Error('memory: record file missing or unreadable; files were preserved: ' + row.path, { cause: error })
    }
  }

  #writeRecordInTx(db, stage, record, options = {}) {
    if (options.archive !== undefined) {
      const archivedId = db.prepare('SELECT record_id FROM archived_compactions WHERE session_id = ? AND compaction_id = ?')
        .get(options.archive.sessionId, options.archive.compactionId)?.record_id
      if (archivedId !== undefined) {
        const archived = this.#getInTx(db, archivedId)
        if (archived === undefined) throw new Error('memory: archived compaction points to a missing record')
        if (options.archive.events === undefined || record.provenance?.archiveIntegrityVersion !== 2 || this.wasArchived(options.archive.sessionId, options.archive.compactionId, { requireComplete: true }) !== undefined) return archived
        if (archivedId !== record.id) throw new Error('memory: legacy archive id does not match the requested compaction')
        db.prepare('DELETE FROM context_events WHERE record_id = ?').run(archivedId)
      }
    }
    const existing = db.prepare('SELECT rowid, path, cold, created_at, provenance_json, revision FROM records WHERE id = ?').get(record.id)
    if (options.expectedRevision !== undefined && existing?.revision !== options.expectedRevision) {
      const error = new Error('memory: record changed during update; retry after re-reading it')
      error.code = 'MEMEX_CONFLICT'
      throw error
    }
    if (record.provenance.evidence !== undefined) {
      try {
        record.provenance.evidence = normalizeMemoryEvidence(record.provenance.evidence)
      } catch (error) {
        // Older releases accepted arbitrary provenance. Preserve unchanged
        // legacy evidence on updates, but reject new invalid evidence.
        const previous = existing === undefined ? undefined : parseJson(existing.provenance_json)?.evidence
        if (previous === undefined || !isDeepStrictEqual(previous, record.provenance.evidence)) throw error
      }
    }
    if (options.archive !== undefined && existing !== undefined) {
      const prior = this.#getInTx(db, record.id)
      const priorSession = prior?.provenance?.sessionId ?? prior?.provenance?.sourceSession
      if (priorSession !== options.archive.sessionId || prior?.provenance?.compactionId !== options.archive.compactionId) {
        throw new Error('memory: archive record id already belongs to a different record')
      }
    }
    if (options.expectedPath !== undefined && existing?.path !== options.expectedPath) {
      throw new Error('memory: record changed during update; retry after re-reading it')
    }
    if (existing !== undefined && !existsSync(existing.path)) {
      throw new Error('memory: record file missing; original and candidate files were preserved: ' + existing.path)
    }
    if (existing !== undefined) record.createdAt = existing.created_at
    const text = renderRecordFile(record)
    const cold = Number(existing?.cold ?? 0) === 1
    const abstract = cold ? abstractOfBody(record.body) : ''
    const preferred = cold
      ? join(this.root, 'cold', record.workspaceKey, record.id + '.md')
      : this.recordPath(record.workspaceKey, record.id)
    const file = stage('write', record.id, existing?.path ?? null, preferred, text).path
    const bytes = Buffer.byteLength(text, 'utf8')
    db.prepare(`
      INSERT INTO records (
        id, workspace_key, workspace, scope, session_id, kind, title, summary, use_when,
        tags_json, links_json, provenance_json, path, tokens, bytes, trust, status,
        created_at, updated_at, read_count, last_read_at, cold, abstract
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        workspace_key = excluded.workspace_key, workspace = excluded.workspace,
        scope = excluded.scope, session_id = excluded.session_id, kind = excluded.kind,
        title = excluded.title, summary = excluded.summary, use_when = excluded.use_when,
        tags_json = excluded.tags_json, links_json = excluded.links_json,
        provenance_json = excluded.provenance_json, path = excluded.path,
        tokens = excluded.tokens, bytes = excluded.bytes, trust = excluded.trust,
        status = excluded.status, updated_at = excluded.updated_at,
        cold = excluded.cold, abstract = excluded.abstract
    `).run(
      record.id, record.workspaceKey, record.workspace, record.scope, record.sessionId,
      record.kind, record.title, record.summary, record.useWhen,
      safeJson(record.tags), safeJson(record.links), safeJson(record.provenance),
      file, record.tokens, bytes, record.trust, record.status,
      record.createdAt, record.updatedAt, cold ? 1 : 0, abstract,
    )
    const row = db.prepare('SELECT rowid FROM records WHERE id = ?').get(record.id)
    if (existing !== undefined) db.prepare('DELETE FROM records_fts WHERE rowid = ?').run(row.rowid)
    db.prepare('INSERT INTO records_fts (rowid, title, summary, use_when, tags, abstract) VALUES (?, ?, ?, ?, ?, ?)')
      .run(row.rowid, record.title, record.summary, record.useWhen, tagsText(record.tags), abstract)
    db.prepare('DELETE FROM record_terms WHERE record_id = ?').run(record.id)
    const insertTerm = db.prepare('INSERT OR IGNORE INTO record_terms (record_id, term_hash) VALUES (?, ?)')
    const cardText = [record.title, record.summary, record.useWhen, tagsText(record.tags)].join(' ')
    for (const hash of new Set([...bodyTermHashes(record.body), ...bodyTermHashes(cardText)])) insertTerm.run(record.id, hash)
    record.revision = db.prepare("INSERT INTO index_metadata (name, version) VALUES ('record_revision', 1) ON CONFLICT(name) DO UPDATE SET version = index_metadata.version + 1 RETURNING version").get().version
    db.prepare('UPDATE records SET terms_indexed = 1, revision = ? WHERE id = ?').run(record.revision, record.id)
    if (options.archive !== undefined) {
      this.insertContextEvents(db, record.id, options.archive.events)
      db.prepare('INSERT INTO archived_compactions (session_id, compaction_id, record_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(session_id, compaction_id) DO UPDATE SET record_id = excluded.record_id, created_at = excluded.created_at')
        .run(options.archive.sessionId, options.archive.compactionId, record.id, Date.now())
    }
    return { ...record, path: file }
  }

  /** Persist a record and its index without replacing the previously indexed file. */
  write(input, options = {}) {
    const record = this.normalize(input, { deferEvidenceValidation: true })
    try {
      const db = this.database()
      return withFileTransaction(
        this.root,
        db,
        (stage) => this.#writeRecordInTx(db, stage, record, options),
        (error) => this.logger?.()?.warn?.('memory: file cleanup deferred: ' + error.message),
      )
    } catch (error) {
      this.#decorateWriteError(error, record.id)
      throw error
    }
  }

  /**
   * Run a multi-record operation atomically inside one `withFileTransaction`
   * (`BEGIN IMMEDIATE` + coordinated copy-on-write file staging and rollback).
   */
  transactRecords(work, options = {}) {
    if (typeof work !== 'function') {
      throw new TypeError('memory: transactRecords requires a work(tx) callback')
    }
    const db = this.database()
    const faultHook = typeof options?._faultHook === 'function' ? options._faultHook : undefined
    return withFileTransaction(
      this.root,
      db,
      (stage) => {
        const stagedIds = new Set()
        const tx = {
          db,
          rowById: (id, filter = {}) => this.#rowByIdInTx(db, id, filter),
          get: (id, filter = {}) => this.#getInTx(db, id, filter),
          write: (input, writeOptions = {}) => {
            const record = this.normalize(input, { deferEvidenceValidation: true })
            if (stagedIds.has(record.id)) {
              const dupErr = new Error(`memory: record "${record.id}" cannot be staged more than once within the same transaction`)
              dupErr.code = 'MEMEX_DUPLICATE_TX_WRITE'
              throw dupErr
            }
            const guardedStage = (kind, id, oldPath, preferred, text) => {
              if (stagedIds.has(id)) {
                const dupErr = new Error(`memory: record "${id}" cannot be staged more than once within the same transaction`)
                dupErr.code = 'MEMEX_DUPLICATE_TX_WRITE'
                throw dupErr
              }
              stagedIds.add(id)
              return stage(kind, id, oldPath, preferred, text)
            }
            try {
              return this.#writeRecordInTx(db, guardedStage, record, writeOptions)
            } catch (error) {
              this.#decorateWriteError(error, record.id)
              throw error
            }
          },
          setStatus: (id, status, filter = {}) => {
            if (!MEMORY_STATUSES.includes(status)) throw new Error(`memory: unknown status "${status}"`)
            const record = tx.get(id, filter)
            if (record === undefined) return undefined
            return tx.write(
              { ...record, id, status, createdAt: record.createdAt, body: record.body },
              { expectedPath: record.path, expectedRevision: record.revision },
            )
          },
          faultPoint: (stepName) => {
            if (faultHook !== undefined) faultHook(stepName, tx)
          },
        }
        const result = work(tx)
        tx.faultPoint('before_commit')
        if (typeof options?._faultBeforeCommit === 'function') {
          options._faultBeforeCommit(tx)
        } else if (options?._faultBeforeCommit === true) {
          const faultErr = new Error('memory: injected fault before transaction commit')
          faultErr.code = 'MEMEX_FAULT_BEFORE_COMMIT'
          throw faultErr
        }
        return result
      },
      (error) => this.logger?.()?.warn?.('memory: file cleanup deferred: ' + error.message),
    )
  }

  /** Read one stored row as a card, without the body. */
  cardFromRow(row) {
    return {
      id: row.id,
      workspaceKey: row.workspace_key,
      kind: row.kind,
      scope: row.scope,
      workspace: row.workspace,
      sessionId: row.session_id,
      title: row.title,
      summary: row.summary,
      useWhen: row.use_when,
      tags: parseJson(row.tags_json),
      links: parseJson(row.links_json),
      provenance: parseJson(row.provenance_json),
      path: row.path,
      tokens: row.tokens,
      bytes: row.bytes,
      trust: row.trust,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      revision: row.revision,
      readCount: row.read_count,
      lastReadAt: row.last_read_at ?? undefined,
      cold: Number(row.cold) === 1,
    }
  }

  /**
   * Persist canonical context events for one record (context-materialization
   * step 1). Old databases get the table lazily; calls are idempotent.
   * @param {{recordId:string, events:object[]}} input
   * @returns {number} number of persisted events
   */
  insertContextEvents(db, recordId, events) {
    const insert = db.prepare(`
      INSERT INTO context_events (event_id, record_id, session_id, sequence, role, type, content, content_format, tool_name, tool_call_id, tool_arguments, attachments_json, checksum, created_at, block_index)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id) DO UPDATE SET
        record_id=excluded.record_id, sequence=excluded.sequence, role=excluded.role, type=excluded.type,
        content=excluded.content, content_format=excluded.content_format, tool_name=excluded.tool_name,
        tool_call_id=excluded.tool_call_id, tool_arguments=excluded.tool_arguments,
        attachments_json=excluded.attachments_json, checksum=excluded.checksum, created_at=excluded.created_at, block_index=excluded.block_index
    `)
    let count = 0
    for (const input of Array.isArray(events) ? events : []) {
      const event = canonicalContextEvent({ ...input, recordId })
      const owner = db.prepare('SELECT record_id, session_id FROM context_events WHERE event_id = ?').get(event.id)
      if (owner !== undefined && (owner.record_id !== recordId || owner.session_id !== (event.sessionId ?? null))) throw new Error('memory: context event ID belongs to another owner')
      insert.run(event.id, recordId, event.sessionId ?? null, event.sequence, event.role, event.type, event.content, event.contentFormat, event.toolName ?? null, event.toolCallId ?? null, event.toolArguments === undefined ? null : event.toolArguments, JSON.stringify(event.attachments), checksumContextEvent(event), event.createdAt ?? 0, event.blockIndex ?? null)
      count += 1
    }
    return count
  }

  appendContextEvents({ recordId, events } = {}) {
    if (typeof recordId !== 'string' || recordId.length === 0) throw new TypeError('appendContextEvents: recordId is required')
    const db = this.database()
    db.exec('BEGIN IMMEDIATE')
    try {
      const count = this.insertContextEvents(db, recordId, events)
      db.exec('COMMIT')
      return count
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  /** @returns {object[]} canonical context events for one record, in sequence order. */
  listContextEvents(recordId, options = {}) {
    if (options.sequence !== undefined && !Number.isSafeInteger(options.sequence)) throw new TypeError('context event sequence must be an integer')
    const rows = options.sequence === undefined
      ? this.database().prepare('SELECT * FROM context_events WHERE record_id = ? ORDER BY sequence ASC, event_id ASC').all(recordId)
      : this.database().prepare('SELECT * FROM context_events WHERE record_id = ? AND sequence = ? ORDER BY event_id ASC').all(recordId, options.sequence)
    return rows.map((row) => {
      const event = canonicalContextEvent({
        id: row.event_id, role: row.role, type: row.type, sequence: row.sequence, sessionId: row.session_id ?? undefined,
        content: row.content, contentFormat: row.content_format, toolName: row.tool_name ?? undefined,
        toolCallId: row.tool_call_id ?? undefined, toolArguments: row.tool_arguments ?? undefined,
        attachments: JSON.parse(row.attachments_json ?? '[]'), recordId: row.record_id, createdAt: row.created_at, blockIndex: row.block_index ?? undefined,
      })
      const checksum = checksumContextEvent(event)
      if (row.checksum !== checksum) throw new Error(`context event checksum mismatch: ${row.event_id}`)
      return { ...event, checksum }
    }).sort((a, b) => a.sequence - b.sequence || (a.blockIndex ?? Number(a.id.match(/:(\d+)$/)?.[1] ?? 0)) - (b.blockIndex ?? Number(b.id.match(/:(\d+)$/)?.[1] ?? 0)) || a.id.localeCompare(b.id))
  }

  /** Load one record including its body read from the file. */
  get(id, filter = {}) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const row = this.rowById(id, filter)
      if (row === undefined) return undefined
      try {
        return { ...this.cardFromRow(row), body: recordBodyFromFile(readFileSync(row.path, 'utf8')) }
      } catch (error) {
        const latest = this.rowById(id, filter)
        if (latest === undefined) return undefined
        if (error?.code === 'ENOENT' && latest.path !== row.path) continue
        throw new Error('memory: record file missing or unreadable; files were preserved: ' + row.path, { cause: error })
      }
    }
    throw new Error('memory: record changed repeatedly while reading: ' + id)
  }

  /**
   * Resolve the workspace/visibility filter shared by every query.
   * @param {object} filter - Query filter.
   * @param {{alias?: string}} [options] - Optional table alias prefix (`"r."` for joined SQL).
   * @returns {{clauses: string[], params: unknown[]}} SQL clauses and parameters.
   */
  workspaceClause(filter, options = {}) {
    const alias = options.alias ?? ''
    const col = (name) => `${alias}${name}`
    const clauses = []
    const params = []
    if (filter.workspaceKey !== undefined) {
      clauses.push(`${col('workspace_key')} = ?`)
      params.push(filter.workspaceKey)
    }
    if (filter.kind !== undefined) {
      clauses.push(`${col('kind')} = ?`)
      params.push(filter.kind)
    }
    if (filter.status !== undefined) {
      clauses.push(`${col('status')} = ?`)
      params.push(filter.status)
    } else if (filter.excludeSuperseded === true) {
      clauses.push(`${col('status')} != 'superseded'`)
    }
    const evidence = (key) => evidenceField(key, col('provenance_json'))
    if (filter.evidenceCutoff !== undefined) {
      const observed = evidence('observedAt')
      clauses.push(`(typeof(${observed}) = 'text' AND ${observed} GLOB '????-??-??T??:??:??.???Z' AND strftime('%Y-%m-%dT%H:%M:%fZ', julianday(${observed})) IS ${observed} AND ${observed} <= ?)`)
      params.push(filter.evidenceCutoff)
    }
    if (filter.excludeExpired === true) {
      const source = evidence('source'), expiry = evidence('validUntil')
      // Unknown or legacy metadata is not an expiry claim. New evidence uses
      // canonical UTC timestamps; normalize dates to reject malformed historical values.
      clauses.push(`(typeof(${source}) != 'text' OR trim(${source}) = '' OR typeof(${expiry}) != 'text' OR ${expiry} NOT GLOB '????-??-??T??:??:??.???Z' OR strftime('%Y-%m-%dT%H:%M:%fZ', julianday(${expiry})) IS NOT ${expiry} OR ${expiry} > ?)`)
      params.push(filter.evidenceCutoff ?? (typeof filter.asOfIso === 'string' && filter.asOfIso ? filter.asOfIso : new Date().toISOString()))
    }
    if (filter.source !== undefined) { clauses.push(`${evidence('source')} = ?`); params.push(typeof filter.source === 'string' ? filter.source.trim() : filter.source) }
    if (filter.version !== undefined) { clauses.push(`${evidence('version')} = ?`); params.push(typeof filter.version === 'string' ? filter.version.trim() : filter.version) }
    if (filter.cold !== undefined) {
      clauses.push(`${col('cold')} = ?`)
      params.push(filter.cold ? 1 : 0)
    }
    if (filter.scopes !== undefined && Array.isArray(filter.scopes)) {
      const scopes = filter.scopes.filter((scope) => MEMORY_SCOPES.includes(scope))
      if (scopes.length === 0) {
        clauses.push('0')
      } else if (!scopes.includes('workspace')) {
        clauses.push(`${col('scope')} = ?`)
        params.push('session')
        if (filter.sessionId !== undefined) {
          clauses.push(`${col('session_id')} = ?`)
          params.push(filter.sessionId)
        }
      } else if (scopes.length > 0 && !scopes.includes('session')) {
        clauses.push(`${col('scope')} = ?`)
        params.push('workspace')
      } else if (scopes.length > 0) {
        clauses.push(`(${col('scope')} = 'workspace' OR (${col('scope')} = 'session' AND ${col('session_id')} = ?))`)
        params.push(filter.sessionId ?? '')
      }
    } else {
      if (filter.sessionId !== undefined && (filter.scope === undefined || filter.scope === 'session')) {
        clauses.push(`${col('session_id')} = ?`)
        params.push(filter.sessionId)
      }
      if (filter.scope !== undefined) {
        clauses.push(`${col('scope')} = ?`)
        params.push(filter.scope)
      }
    }
    return { clauses, params }
  }

  // Evidence mode uses exact identifiers or a conjunction of title terms first.
  // Explicit quotes are verified against the card or original body. One ranked
  // FTS retry is available if the first bounded candidate set yields no hit.
  #evidenceSearch(query, db, limit) {
    const quotes = [...String(query.query).matchAll(/"([^"\n]{2,160})"/gu)].slice(0, 4)
    const phrases = quotes.map(match => match[1].toLowerCase())
    const topic = quotes.reduce((text, match) => text.replace(match[0], ' '), String(query.query))
    const terms = memoryQueryTerms(topic, query.maxTerms).map(term => term.toLowerCase())
    const anchors = terms.filter(term => /[0-9_/:]/.test(term) || (terms.length === 1 && term.includes('-'))).slice(0, 4)
    const lexical = terms.filter(term => [...term].length >= 3)
    const { clauses, params } = this.workspaceClause(query, { alias: 'r.' })
    const where = clauses.map(clause => ` AND ${clause}`).join('')
    const cap = Math.min(80, Math.max(16, limit * 8))
    const ftsTerm = term => '"' + term.replaceAll('"', '""') + '"'
    // Adaptive source-first vs FTS-first plan: probe at most (sourceFirstMaxRows + 1)
    // entries in the covering `records_evidence_source_index` B-tree (zero heap page reads!).
    const scoped = query.source !== undefined
    let indexRowsCapped = 0
    if (scoped && !query._forceEvidencePlan) {
      const probeLimit = (anchors.length ? DEFAULT_PLAN_CALIBRATION.anchorSourceFirstMaxRows : DEFAULT_PLAN_CALIBRATION.sourceFirstMaxRows) + 1
      const srcExpr = evidenceField('source')
      const verExpr = evidenceField('version')
      if (query.version !== undefined && query.workspaceKey !== undefined) {
        indexRowsCapped = this.#prepareSearch(
          db,
          `SELECT rowid FROM records INDEXED BY records_evidence_source_index WHERE ${srcExpr} = ? AND workspace_key = ? AND ${verExpr} = ? LIMIT ?`,
        ).all(query.source.trim(), query.workspaceKey, query.version.trim(), probeLimit).length
      } else if (query.workspaceKey !== undefined) {
        indexRowsCapped = this.#prepareSearch(
          db,
          `SELECT rowid FROM records INDEXED BY records_evidence_source_index WHERE ${srcExpr} = ? AND workspace_key = ? LIMIT ?`,
        ).all(query.source.trim(), query.workspaceKey, probeLimit).length
      } else {
        indexRowsCapped = this.#prepareSearch(
          db,
          `SELECT rowid FROM records INDEXED BY records_evidence_source_index WHERE ${srcExpr} = ? LIMIT ?`,
        ).all(query.source.trim(), probeLimit).length
      }
    }
    const plan = chooseEvidencePlan({
      hasSource: scoped,
      indexRowsCapped,
      queryClass: anchors.length ? 'anchor' : 'fts',
      forcePlan: query._forceEvidencePlan,
    })
    const ftsPlan = anchors.length && scoped && !query._forceEvidencePlan
      ? chooseEvidencePlan({ hasSource: scoped, indexRowsCapped, queryClass: 'fts' })
      : plan
    const useSourceFirstFts = ftsPlan.strategy === 'source_first'
    const from = useSourceFirstFts
      ? 'records r INDEXED BY records_evidence_source_index CROSS JOIN records_fts'
      : 'records_fts JOIN records r'
    // Keep equal-rank candidates in deterministic rowid order before LIMIT truncates the set
    // across both source_first and fts_first plans.
    const fts = (expression, ranked) => this.#prepareSearch(db, `
      SELECT r.* FROM ${from} ON r.rowid = records_fts.rowid
      WHERE records_fts MATCH ? ${where} ${ranked ? (scoped ? 'ORDER BY rank, r.rowid' : 'ORDER BY rank, r.rowid') : 'ORDER BY r.rowid'} LIMIT ?
    `).all(expression, ...params, cap)
    const boundary = anchors.map(term =>
      new RegExp('(?:^|[^a-z0-9_./:-])' + term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?=$|[^a-z0-9_./:-]|[.]($|\\s))', 'i'))
    const scoreRows = rows => {
      const ranked = []
      for (const row of rows) {
        const title = row.title.toLowerCase()
        const metadata = [row.id, title, row.summary, row.use_when, row.abstract].join(' ').toLowerCase()
        const matches = text => boundary.every(pattern => pattern.test(text)) && phrases.every(phrase => text.includes(phrase))
        let text = metadata
        if (!matches(text)) {
          let bodyText = ''
          if (query._reader) {
            const readRes = query._reader.read(row.id, { phase: 'retrieval' })
            if (readRes.status !== 'ok') continue
            bodyText = readRes.body
          } else {
            bodyText = recordBodyFromFile(readFileSync(row.path, 'utf8'))
          }
          text += '\n' + bodyText.toLowerCase()
          if (!matches(text)) continue
        }
        const score = terms.reduce((n, term) => n + 3 * Number(title.includes(term)) + Number(text.includes(term)), 0)
        if (!score && !phrases.length && row.id !== query.query) continue
        ranked.push({ row, score: score + (anchors.includes(row.id.toLowerCase()) ? 100 : 0) })
      }
      ranked.sort((a, b) => b.score - a.score || b.row.updated_at - a.row.updated_at || a.row.id.localeCompare(b.row.id))
      return ranked.slice(0, limit).map(({ row }) => ({
        ...this.cardFromRow(row), snippet: makeSnippet(row.summary || row.title, query.query),
      }))
    }

    let rows
    if (anchors.length) {
      const slots = anchors.map(() => '?').join(', ')
      const hashes = anchors.map(fnv1a32)
      if (scoped && plan.strategy === 'source_first') {
        rows = this.#prepareSearch(db, `
          SELECT r.* FROM records r INDEXED BY records_evidence_source_index
          WHERE (r.id IN (${slots}) OR EXISTS (
            SELECT 1 FROM record_terms t WHERE t.record_id = r.id AND t.term_hash IN (${slots})
          )) ${where}
          ORDER BY (r.id IN (${slots})) DESC, r.updated_at DESC, r.rowid ASC LIMIT ?
        `).all(...anchors, ...hashes, ...params, ...anchors, cap)
      } else {
        const { clauses: c1, params: p1 } = this.workspaceClause(query, { alias: 'r1.' })
        const { clauses: c2, params: p2 } = this.workspaceClause(query, { alias: 'r2.' })
        const w1 = c1.map((c) => ` AND ${c}`).join('')
        const w2 = c2.map((c) => ` AND ${c}`).join('')
        rows = this.#prepareSearch(db, `
          SELECT r.* FROM records r WHERE r.rowid IN (
            SELECT r1.rowid FROM records r1 WHERE r1.id IN (${slots}) ${w1}
            UNION
            SELECT r2.rowid FROM record_terms t JOIN records r2 ON r2.id = t.record_id WHERE t.term_hash IN (${slots}) ${w2}
          ) ORDER BY (r.id IN (${slots})) DESC, r.updated_at DESC, r.rowid ASC LIMIT ?
        `).all(...anchors, ...p1, ...hashes, ...p2, ...anchors, cap)
      }
    } else if (lexical.length) {
      rows = fts('title : (' + lexical.map(ftsTerm).join(' AND ') + ')', false)
    } else {
      rows = []
    }
    if (query._planTrace && typeof query._planTrace === 'object') {
      query._planTrace.plan = ftsPlan
      query._planTrace.anchorPlan = plan
      query._planTrace.candidateIdsStage1 = rows.map((r) => r.id)
      query._planTrace.candidateIdsStage2 = null
    }
    let hits = scoreRows(rows)
    if (!hits.length) {
      const retryTerms = [...new Set([...anchors, ...phrases, ...lexical])].filter(term => [...term].length >= 3)
      if (retryTerms.length) {
        const retryRows = fts(retryTerms.map(ftsTerm).join(' OR '), true)
        if (query._planTrace && typeof query._planTrace === 'object') {
          query._planTrace.candidateIdsStage2 = retryRows.map((r) => r.id)
        }
        hits = scoreRows(retryRows)
      } else if (terms.length) return this.search({ ...query, evidenceSearch: false })
    }
    return { hits, total: hits.length }
  }

  /**
   * Ranked search over card fields and bodies.
   *
   * Trigram FTS answers substring queries of three or more code points; shorter
   * terms (common for CJK identifiers and abbreviations like "AI") fall back to
   * a bounded LIKE scan, and a record-body regex scan covers a distinctive
   * identifier that lives only in the archived body. Every path applies the
   * same workspace/kind/status/tag filters, so callers never need to know which
   * one answered. `total` counts the returned hits, not all possible matches.
   */
  search(query) {
    // Historical records remain explicitly searchable by status, but must not
    // enter ordinary search or automatic recall after they are superseded.
    query = { excludeSuperseded: query.status === undefined, excludeExpired: query.includeExpired !== true, ...query }
    const db = this.database()
    const limit = clampLimit(query.limit, 12)
    if (query.evidenceSearch === true && !query.tags?.length) return this.#evidenceSearch(query, db, limit)
    // Natural-language queries are decomposed into bounded retrieval terms; the
    // same extractor drives auto-recall so both paths agree.
    const terms = memoryQueryTerms(query.query, query.maxTerms)
    if (terms.length === 0) return { hits: [], total: 0 }
    const lowerTerms = terms.map((term) => term.toLowerCase())
    const anchorTerms = [...new Set([
      ...lowerTerms,
      ...[...String(query.query).matchAll(/\b\d{1,6}\b/g)].map((match) => match[0]),
    ])]
    const keyTerms = anchorTerms.filter((term) => term.length >= 1 && isIdentifierToken(term))
    const meaningfulTerms = [...new Set(lowerTerms.filter((term) => term.length >= 3))]
    const contentColdTerms = [...new Set(meaningfulTerms.filter((term) => !CONTENT_STOPWORDS.has(term)))]
    const coldTerms = contentColdTerms.length >= 2 ? contentColdTerms : meaningfulTerms
    const { clauses, params } = this.workspaceClause(query, { alias: 'r.' })
    const where = clauses.map((clause) => `AND ${clause}`).join(' ')
    let coldAvailable
    const hasColdRecords = () => {
      coldAvailable ??= this.#prepareSearch(db, 'SELECT 1 FROM records WHERE cold = 1 LIMIT 1').get() !== undefined
      return coldAvailable
    }
    const rowsById = new Map()
    const candidateLimit = limit * 8
    const ftsTerms = terms.filter((term) => Array.from(term).length >= 3).slice(0, 12)
    const ftsMatch = ftsTerms.length > 0
      ? ftsTerms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR ')
      : undefined
    if (ftsMatch !== undefined) {
      const rows = this.#prepareSearch(db, `
        SELECT r.*, snippet(records_fts, 1, '[', ']', '…', 16) AS snippet, bm25(records_fts) AS rank
        FROM records_fts JOIN records r ON r.rowid = records_fts.rowid
        WHERE records_fts MATCH ? ${where}
        ORDER BY rank, r.updated_at DESC LIMIT ?
      `).all(ftsMatch, ...params, candidateLimit)
      for (const row of rows) rowsById.set(row.id, row)
    }
    // Cold-only FTS leg for anchor-free questions: a cold page whose abstract
    // carries the answer must be in the rerank set even when hot cards fill the
    // primary candidate pool. Bounded and cold-only; cheap.
    const coldTextOf = (row) => `${row.title} ${row.summary} ${row.use_when} ${row.abstract ?? ''}`.toLowerCase()
    const hasFullyCoveredColdCandidate = coldTerms.length >= 2 && [...rowsById.values()].some((row) => row.cold === 1 && coldTerms.every((term) => termMatchesLoose(coldTextOf(row), term)))
    const coldFtsTerms = [...new Set([
      ...ftsTerms,
      // Morphology-lite variants for cold-only candidate discovery (decide → deci).
      ...ftsTerms.filter((term) => term.length >= 5).map((term) => term.slice(0, 4)),
    ])]
    const coldFtsMatch = coldFtsTerms.length > 0 ? coldFtsTerms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR ') : undefined
    if (coldFtsMatch !== undefined && keyTerms.length === 0 && !hasFullyCoveredColdCandidate && hasColdRecords()) {
      const coldRows = this.#prepareSearch(db, `
        SELECT r.*, snippet(records_fts, 1, '[', ']', '…', 16) AS snippet, bm25(records_fts) AS rank
        FROM records_fts JOIN records r ON r.rowid = records_fts.rowid
        WHERE records_fts MATCH ? ${where} AND r.cold = 1
        ORDER BY rank, r.updated_at DESC LIMIT ?
      `).all(coldFtsMatch, ...params, Math.max(limit * 16, 80))
      for (const row of coldRows) if (!rowsById.has(row.id)) rowsById.set(row.id, row)
    }
    // Cold abstract LIKE rescue for morphology-lite/synonym queries: FTS
    // trigrams can miss decide ↔ decision, so probe the bounded abstract
    // column with 4-char prefixes of longer English query terms. Only when no
    // fully covered cold candidate exists; cold-tier abstracts are in the DB,
    // so this never reads cold body files.
    if (keyTerms.length === 0 && coldTerms.length >= 2 && !hasFullyCoveredColdCandidate && hasColdRecords()) {
      const likeTerms = [...new Set(coldTerms.filter((term) => term.length >= 5 && /[a-z]/.test(term)).map((term) => term.slice(0, 4)))].slice(0, 4)
      if (likeTerms.length > 0) {
        const { clauses: coldClauses, params: coldParams } = this.workspaceClause({ ...query, cold: 1 }, { alias: 'r.' })
        const coldWhere = coldClauses.length > 0 ? `AND ${coldClauses.join(' AND ')}` : ''
        const likeSql = likeTerms.map(() => 'r.abstract LIKE ?').join(' OR ')
        const coldLikes = this.#prepareSearch(db, `
          SELECT r.*, '' AS snippet, 0 AS rank FROM records r
          WHERE (${likeSql}) ${coldWhere}
          ORDER BY r.updated_at DESC LIMIT 40
        `).all(...likeTerms.map((term) => `%${term}%`), ...coldParams)
        for (const row of coldLikes) if (!rowsById.has(row.id)) rowsById.set(row.id, row)
      }
    }
    // LIKE acts as the second retrieval leg for terms FTS trigrams cannot
    // tokenize (short terms and CJK bigrams). For terms of 3+ characters the
    // trigram index already matches substrings, so the LIKE OR-scan is only
    // worth its cost when the FTS leg is sparse.
    const likeTerms = rowsById.size < limit * 2
      ? terms.slice(0, 8)
      // Dense FTS result: skip the expensive OR-scan for ordinary English
      // words (trigram FTS already covers substrings), but keep CJK terms —
      // Chinese has no word boundaries, so LIKE phrase/run evidence still adds
      // recall that the trigram tokenizer cannot reproduce.
      : terms.filter((term) => Array.from(term).length < 3 || /[\u4e00-\u9fff]/.test(term)).slice(0, 8)
    if (likeTerms.length > 0) {
      const like = likeTerms.map(() => '(r.title LIKE ? OR r.summary LIKE ? OR r.use_when LIKE ? OR r.abstract LIKE ?)').join(' OR ')
      const rows = this.#prepareSearch(db, `
        SELECT r.*, '' AS snippet, 0 AS rank FROM records r
        WHERE (${like}) ${where}
        ORDER BY r.updated_at DESC LIMIT ?
      `).all(...likeTerms.flatMap((term) => [`%${term}%`, `%${term}%`, `%${term}%`, `%${term}%`]), ...params, candidateLimit)
      for (const row of rows) if (!rowsById.has(row.id)) rowsById.set(row.id, row)
    }
    // Body-only fallback: the FTS/LIKE legs cover card fields and cold
    // abstracts, but a distinctive identifier may live only in a hot body.
    // Hot tier only: cold bodies live on disk and are reached by grep/open.
    if (rowsById.size < limit) {
      // A quoted phrase containing LF could never match one line. Apply the
      // same four-term cap before dropping those phrases.
      const scanTerms = terms.filter((term) => term.length >= 3).slice(0, 4)
      if (scanTerms.length > 0) {
        const pattern = scanTerms.filter((term) => !term.includes('\n')).map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
        // Keep the legacy list/read path even when every phrase spans lines.
        const expression = new RegExp(pattern || '(?!)', 'i')
        const candidates = this.#listRows({
          workspaceKey: query.workspaceKey,
          scopes: query.scopes,
          kind: query.kind,
          status: query.status,
          excludeSuperseded: query.excludeSuperseded,
          excludeExpired: query.excludeExpired,
          source: query.source,
          version: query.version,
          sessionId: query.sessionId,
          includeStatus: query.status !== undefined || query.scope !== undefined || query.scopes !== undefined,
          cold: 0,
          limit: 200,
        }, db, 'id, path')
        for (const card of candidates) {
          if (rowsById.size >= limit * 4) break
          if (rowsById.has(card.id)) continue
          let text
          try {
            text = readFileSync(card.path, 'utf8')
          } catch {
            continue
          }
          const match = expression.exec(text)
          if (match === null) continue
          const start = text.lastIndexOf('\n', match.index - 1) + 1
          const end = text.indexOf('\n', match.index)
          const line = text.slice(start, end < 0 ? text.length : end)
          rowsById.set(card.id, { ...this.rowById(card.id), snippet: clipText(line.trim(), 240), rank: 0 })
        }
      }
    }
    // Body rescue: some query terms never matched any card candidate. Use the
    // exact body-term index to rank candidate bodies by how many query terms
    // they contain, then read only those bodies and add a body-hit score. This
    // is what makes facts that live only in a hot body retrievable without
    // scanning every file.
    if (rowsById.size > 0 && terms.length >= 2) {
      const cardSearchText = (row) => `${row.title} ${row.summary} ${row.use_when} ${row.tags_json} ${row.abstract ?? ''}`.toLowerCase()
      const matchedByCards = new Set()
      for (const row of rowsById.values()) {
        const text = cardSearchText(row)
        for (const term of lowerTerms) if (term.length >= 2 && text.includes(term)) matchedByCards.add(term)
      }
      const unmatched = lowerTerms.filter((term) => term.length >= 2 && !matchedByCards.has(term))
      if (unmatched.length > 0) {
        // Rare-anchor rescue: identifier-like query terms (digits, hyphens,
        // paths) select a small, precise body candidate set. Natural-language
        // queries without such a term skip this cheaply instead of scanning
        // every body-term posting.
        const anchors = lowerTerms
          .filter((term) => term.length >= 2 && /[0-9]/.test(term) || /[-_./:]/.test(term))
          .filter((term, index, all) => all.indexOf(term) === index)
          .slice(0, 3)
          .map((term) => fnv1a32(term))
        if (anchors.length > 0) {
          const placeholders = anchors.map(() => '?').join(', ')
          const { clauses, params } = this.workspaceClause({ ...query, cold: 0 }, { alias: 'r.' })
          const where = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : ''
          const candidateRows = this.#prepareSearch(this.database(), `
            SELECT t.record_id AS recordId, COUNT(*) AS matches
            FROM record_terms t JOIN records r ON r.id = t.record_id
            WHERE t.term_hash IN (${placeholders}) ${where}
            GROUP BY t.record_id ORDER BY matches DESC LIMIT 120
          `).all(...anchors, ...params)
          let rescued = 0
          for (const candidate of candidateRows) {
            if (rescued >= limit * 5) break
            if (rowsById.has(candidate.recordId)) continue
            const row = this.rowById(candidate.recordId)
            if (row === undefined) continue
            let body = ''
            try {
              body = recordBodyFromFile(readFileSync(row.path, 'utf8'))
            } catch {
              continue
            }
            const lowerBody = body.toLowerCase()
            const bodyHits = lowerTerms.filter((term) => termMatchesText(lowerBody, term)).length
            if (bodyHits === 0) continue
            rowsById.set(candidate.recordId, { ...row, snippet: makeSnippet(body, query.query), rank: undefined, bodyHits })
            rescued += 1
          }
        }
      }
    }
    // Rare-number body rescue: a bare turn/step number can be the only
    // selective anchor ("turn 285") while all word terms are common. Only
    // anchors with a tiny posting list are used, so ordinary queries do not
    // pay file-read cost and shared numbers cannot flood rerank.
    const numericAnchors = [...new Set(keyTerms.filter((term) => /^\d{1,6}$/.test(term)))]
    if (numericAnchors.length > 0 && rowsById.size > 0) {
      const numericHashes = [...new Set(numericAnchors.map((term) => fnv1a32(term)))]
      const numericPlaceholders = numericHashes.map(() => '?').join(', ')
      const counts = this.#prepareSearch(this.database(), `
        SELECT term_hash AS hash, COUNT(*) AS count FROM record_terms
        WHERE term_hash IN (${numericPlaceholders}) GROUP BY term_hash
      `).all(...numericHashes)
      const rareHashes = counts.filter((entry) => Number(entry.count) <= 2).map((entry) => Number(entry.hash))
      if (rareHashes.length > 0) {
        const rarePlaceholders = rareHashes.map(() => '?').join(', ')
        const { clauses, params } = this.workspaceClause({ ...query, cold: 0 }, { alias: 'r.' })
        const where = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : ''
        const candidates = this.#prepareSearch(this.database(), `
          SELECT t.record_id AS recordId, COUNT(*) AS matches
          FROM record_terms t JOIN records r ON r.id = t.record_id
          WHERE t.term_hash IN (${rarePlaceholders}) ${where}
          GROUP BY t.record_id ORDER BY matches DESC LIMIT 24
        `).all(...rareHashes, ...params)
        const scoreTerms = [...new Set([...lowerTerms, ...keyTerms])]
        for (const candidate of candidates) {
          const existing = rowsById.get(candidate.recordId)
          const row = existing ?? this.rowById(candidate.recordId)
          if (row === undefined) continue
          let body = ''
          try {
            body = recordBodyFromFile(readFileSync(row.path, 'utf8'))
          } catch {
            continue
          }
          const lowerBody = body.toLowerCase()
          const anchorHitsInBody = numericAnchors.filter((term) => termMatchesText(lowerBody, term)).length
          if (anchorHitsInBody === 0) continue
          const bodyHits = scoreTerms.filter((term) => termMatchesText(lowerBody, term)).length
          if (existing !== undefined) {
            if (Number(existing.bodyHits) >= bodyHits) continue
            existing.bodyHits = bodyHits
            existing.snippet = makeSnippet(body, query.query)
            existing.rank = undefined
          } else {
            rowsById.set(candidate.recordId, { ...row, snippet: makeSnippet(body, query.query), rank: undefined, bodyHits })
          }
        }
      }
    }
    // Cold-anchor rescue: cold records only expose a bounded abstract, but
    // `record_terms` now indexes card fields and bare numbers too. Use the
    // exact anchors (identifiers / turn numbers) to find cold candidates even
    // when the card legs rank them out of the top limit.
    if (keyTerms.length > 0 && hasColdRecords()) {
      const hashes = [...new Set(keyTerms.map((term) => fnv1a32(term)))]
      const placeholders = hashes.map(() => '?').join(', ')
      const { clauses, params } = this.workspaceClause({ ...query, cold: 1 }, { alias: 'r.' })
      const where = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : ''
      const coldRows = this.#prepareSearch(this.database(), `
        SELECT r.*, '' AS snippet, 0 AS rank, COUNT(*) AS anchorHits
        FROM record_terms t JOIN records r ON r.id = t.record_id
        WHERE t.term_hash IN (${placeholders}) ${where}
        GROUP BY t.record_id ORDER BY anchorHits DESC LIMIT 40
      `).all(...hashes, ...params)
      for (const row of coldRows) {
        if (rowsById.has(row.id)) continue
        rowsById.set(row.id, { ...row, rank: 0 })
      }
    }
    // Anchor-free natural-language rescue: when a query has no number/ID
    // anchor and the card legs only provide weak lexical coverage, scan the
    // bounded hot tier bodies (the context tail is small by construction) for
    // query-term coverage. Cold records are handled by abstract FTS/cold rescue.
    const hasAnchorTerm = keyTerms.length > 0
    if (!hasAnchorTerm && meaningfulTerms.length >= 2) {
      let bestCoverage = 0
      for (const row of rowsById.values()) {
        const text = `${row.title} ${row.summary} ${row.use_when} ${row.tags_json} ${row.abstract ?? ''}`.toLowerCase()
        bestCoverage = Math.max(bestCoverage, meaningfulTerms.filter((term) => termMatchesText(text, term)).length)
      }
      const requiredCoverage = Math.max(2, Math.ceil(meaningfulTerms.length * 0.5))
      if (bestCoverage === 0) {
        const { clauses, params } = this.workspaceClause({ ...query, cold: 0 }, { alias: 'r.' })
        const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
        const hotRows = this.#prepareSearch(this.database(), `
          SELECT r.*, '' AS snippet, 0 AS rank FROM records r ${where}
          ORDER BY r.updated_at DESC LIMIT 240
        `).all(...params)
        for (const row of hotRows) {
          if (rowsById.has(row.id) && Number(rowsById.get(row.id).bodyHits) > 0) continue
          let body = ''
          try {
            body = recordBodyFromFile(readFileSync(row.path, 'utf8'))
          } catch {
            continue
          }
          const lowerBody = body.toLowerCase()
          const coverage = meaningfulTerms.filter((term) => termMatchesText(lowerBody, term)).length
          if (coverage < requiredCoverage) continue
          const existing = rowsById.get(row.id)
          if (existing !== undefined) {
            existing.bodyHits = coverage
            existing.snippet = makeSnippet(body, query.query)
            existing.rank = undefined
          } else {
            rowsById.set(row.id, { ...row, snippet: makeSnippet(body, query.query), rank: undefined, bodyHits: coverage })
          }
        }
      }
    }
    // Partial cold boosts are suppressed when a hot card already covers every
    // meaningful term: the hot card is the precise answer, and a partial cold
    // match must not displace it just because it is older.
    const hotHasFullCoverage = coldTerms.length >= 2 && [...rowsById.values()].some((row) => row.cold === 0 && coldTerms.every((term) => termMatchesLoose(`${row.title} ${row.summary} ${row.use_when} ${row.tags_json} ${row.abstract ?? ''}`.toLowerCase(), term)))
    const bestHotCoverage = [...rowsById.values()].filter((row) => row.cold === 0).reduce((best, row) => {
      const text = `${row.title} ${row.summary} ${row.use_when} ${row.tags_json} ${row.abstract ?? ''}`.toLowerCase()
      return Math.max(best, coldTerms.filter((term) => termMatchesLoose(text, term)).length)
    }, 0)
    // Hybrid rerank: lexical field matches + body evidence + cold abstract + recency.
    const now = Date.now()
    const fieldHits = (value, weight) => {
      const text = String(value ?? '').toLowerCase()
      if (text.length === 0) return 0
      let hits = 0
      for (const term of lowerTerms) if (text.includes(term)) hits += 1
      return hits * weight
    }
    const ranked = []
    const sweep = { ...DEFAULT_RERANK_WEIGHTS, ...(query.rerank ?? {}) }
    const rankScale = Math.max(Number.EPSILON, ...[...rowsById.values()].map(row => Math.max(0, -Number(row.rank ?? 0))))
    for (const row of rowsById.values()) {
      const card = this.cardFromRow(row)
      const ageDays = Math.max(0, (now - (card.updatedAt ?? now)) / 86_400_000)
      const rankScore = row.rank === 0 || row.rank === undefined ? 0.35 : Math.max(0, -Number(row.rank)) / rankScale
      const score = rankScore * sweep.bm25
        + fieldHits(card.title, sweep.title)
        + fieldHits(card.summary, sweep.summary)
        + fieldHits(card.useWhen, sweep.useWhen)
        + fieldHits(tagsText(card.tags), sweep.tags)
        + fieldHits(row.abstract, sweep.abstract)
        + (card.cold === true
          ? keyTerms.filter((term) => termMatchesText(`${row.title} ${row.summary} ${row.use_when} ${row.abstract ?? ''}`.toLowerCase(), term)).length * (sweep.coldAnchor ?? 0)
          : 0)
        + (card.cold === true && keyTerms.length === 0
          ? (() => {
              const abstract = String(row.abstract ?? '').toLowerCase()
              const coldAbstractHits = coldTerms.filter((term) => termMatchesLoose(abstract, term)).length
              if (coldTerms.length < 2) return 0
              if (coldAbstractHits >= coldTerms.length) return coldAbstractHits * (sweep.coldAbstract ?? 4)
              // Partial/synonym coverage: only a conservative majority gets a
              // smaller boost, so partial keyword overlap cannot displace a
              // precise hot card on its own.
              return coldTerms.every((term) => /^[a-z][a-z0-9_-]*$/.test(term)) && !hotHasFullCoverage && coldAbstractHits > bestHotCoverage && coldAbstractHits >= 3 && coldAbstractHits / coldTerms.length >= 0.75
                ? coldAbstractHits * (sweep.coldPartial ?? 2)
                : 0
            })()
          : 0)
        + (Number(row.bodyHits) || 0) * sweep.body
        + Math.max(0, 1 - ageDays / 60) * sweep.recency
        - (card.cold === true ? sweep.coldPenalty : 0)
      ranked.push({ card, row, score })
    }
    ranked.sort((left, right) => right.score - left.score || (right.card.updatedAt ?? 0) - (left.card.updatedAt ?? 0))
    if (process.env.DEBUG_RESCUE) console.error('DBG top', ranked.slice(0,8).map(e=>({title:e.card.title, score:+e.score.toFixed(1), body:e.row.bodyHits})))
    const tagFilter = Array.isArray(query.tags) ? query.tags.filter((tag) => typeof tag === 'string' && tag.length > 0) : []
    const hits = []
    for (const { card, row } of ranked) {
      if (query.excludeSuperseded === true && card.status === 'superseded') continue
      if (tagFilter.length > 0 && !tagFilter.every((tag) => tagsText(card.tags).includes(tag))) continue
      hits.push({
        ...card,
        snippet: row.snippet === '' || row.snippet === null ? makeSnippet(`${card.summary} ${card.title}`, query.query) : row.snippet,
      })
      if (hits.length >= limit) break
    }
    return { hits, total: hits.length }
  }

  /** Load the raw row backing one record id. */
  rowById(id, filter = {}) {
    const { clauses, params } = this.workspaceClause(filter)
    const where = clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : ''
    return this.#prepareSearch(this.database(), `SELECT * FROM records WHERE id = ?${where}`).get(id, ...params)
  }

  /** Card-level listing in the requested order. */
  list(filter = {}) {
    return this.#listRows(filter, this.database()).map((row) => this.cardFromRow(row))
  }

  #listRows(filter, db, columns = '*') {
    filter = { excludeExpired: filter.includeExpired !== true, ...filter }
    const { clauses, params } = this.workspaceClause(filter)
    const limit = clampLimit(filter.limit, 20)
    if (filter.status === undefined && filter.includeStatus === undefined) {
      clauses.push("status != 'superseded'")
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const order = filter.sort === 'oldest' ? 'created_at ASC' : 'updated_at DESC'
    return this.#prepareSearch(db, `SELECT ${columns} FROM records ${where} ORDER BY ${order} LIMIT ?`).all(...params, limit)
  }

  /** Regex search over visible stored bodies, stopping at the requested hit limit. */
  grep(request) {
    const pattern = String(request?.pattern ?? '')
    if (pattern.length === 0) throw new Error('memory: grep requires a pattern')
    let expression
    try {
      expression = new RegExp(pattern, 'i')
    } catch (error) {
      throw new Error(`memory: invalid grep pattern: ${error instanceof Error ? error.message : String(error)}`)
    }
    const limit = clampLimit(request.limit, 30)
    const filter = { workspaceKey: request.workspaceKey, excludeSuperseded: request.id === undefined, excludeExpired: request.id === undefined }
    if (request.scopes !== undefined) filter.scopes = request.scopes
    if (request.scope !== undefined) filter.scope = request.scope
    if (request.sessionId !== undefined) filter.sessionId = request.sessionId
    let rows
    if (request.id === undefined) {
      const { clauses, params } = this.workspaceClause(filter)
      const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
      rows = this.database().prepare(`SELECT id, title, path, status, provenance_json FROM records ${where} ORDER BY updated_at DESC`).all(...params)
    } else {
      rows = this.database().prepare('SELECT * FROM records WHERE id = ?').all(request.id).filter((row) => {
        if (row.workspace_key !== request.workspaceKey) return false
        if (request.scopes !== undefined) {
          if (row.scope === 'workspace') return request.scopes.includes('workspace')
          if (row.scope === 'session') return request.scopes.includes('session') && (request.sessionId === undefined || row.session_id === request.sessionId)
          return false
        }
        if (request.scope !== undefined && row.scope !== request.scope) return false
        if (request.sessionId !== undefined && row.scope === 'session' && row.session_id !== request.sessionId) return false
        return true
      })
    }
    const hits = []
    for (const row of rows) {
      let current = row
      let text
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          text = readFileSync(current.path, 'utf8')
          break
        } catch (error) {
          const latest = this.rowById(row.id, filter)
          if (latest === undefined) { current = undefined; break }
          if (error?.code === 'ENOENT' && latest.path !== current.path) { current = latest; continue }
          throw new Error('memory: record file missing or unreadable; files were preserved: ' + current.path, { cause: error })
        }
      }
      if (current === undefined) continue
      if (text === undefined) throw new Error('memory: record changed repeatedly while reading: ' + row.id)
      const lines = recordBodyFromFile(text).split('\n')
      for (let index = 0; index < lines.length; index += 1) {
        if (!expression.test(lines[index])) continue
        hits.push({ id: row.id, title: row.title, status: current.status, provenance: parseJson(current.provenance_json), line: index + 1, text: clipText(lines[index].trim(), 240) })
        if (hits.length >= limit) return hits
      }
    }
    return hits
  }

  /**
   * Move one record's raw file to the cold tier and exclude it from hot-pool
   * accounting. The record stays searchable/openable by id; only its prompt
   * footprint is released. Idempotent for already-cold records.
   * @param {string} id - Record id.
   * @returns {object|undefined} Updated card, or undefined for an unknown id.
   */
  archiveCold(id) {
    const db = this.database()
    return withFileTransaction(this.root, db, (stage) => {
      const row = db.prepare('SELECT * FROM records WHERE id = ?').get(id)
      if (row === undefined) return undefined
      if (Number(row.cold) === 1) return this.cardFromRow(row)
      if (!existsSync(row.path)) throw new Error('memory: record file missing; original and candidate files were preserved: ' + row.path)
      const abstract = abstractOfBody(recordBodyFromFile(readFileSync(row.path, 'utf8')))
      const preferred = join(this.root, 'cold', row.workspace_key, id + '.md')
      const target = stage('move', id, row.path, preferred).path
      const nextRev = db.prepare("INSERT INTO index_metadata (name, version) VALUES ('record_revision', 1) ON CONFLICT(name) DO UPDATE SET version = index_metadata.version + 1 RETURNING version").get().version
      db.prepare('UPDATE records SET cold = 1, path = ?, updated_at = ?, abstract = ?, revision = ? WHERE id = ?').run(target, Date.now(), abstract, nextRev, id)
      db.prepare('UPDATE records_fts SET abstract = ? WHERE rowid = (SELECT rowid FROM records WHERE id = ?)').run(abstract, id)
      return this.cardFromRow(db.prepare('SELECT * FROM records WHERE id = ?').get(id))
    }, (error) => this.logger?.()?.warn?.('memory: file cleanup deferred: ' + error.message))
  }

  /**
   * Move a cold record's file back into the hot pool.
   * @param {string} id - Record id.
   * @returns {object|undefined} Updated card, or undefined for an unknown id.
   */
  restoreCold(id, filter = {}) {
    const db = this.database()
    return withFileTransaction(this.root, db, (stage) => {
      const row = this.rowById(id, filter)
      if (row === undefined) return undefined
      if (Number(row.cold) !== 1) return this.cardFromRow(row)
      if (!existsSync(row.path)) throw new Error('memory: record file missing; original and candidate files were preserved: ' + row.path)
      const preferred = this.recordPath(row.workspace_key, id)
      const target = stage('move', id, row.path, preferred).path
      const nextRev = db.prepare("INSERT INTO index_metadata (name, version) VALUES ('record_revision', 1) ON CONFLICT(name) DO UPDATE SET version = index_metadata.version + 1 RETURNING version").get().version
      db.prepare("UPDATE records SET cold = 0, path = ?, updated_at = ?, abstract = '', revision = ? WHERE id = ?").run(target, Date.now(), nextRev, id)
      db.prepare("UPDATE records_fts SET abstract = '' WHERE rowid = (SELECT rowid FROM records WHERE id = ?)").run(id)
      return this.cardFromRow(db.prepare('SELECT * FROM records WHERE id = ?').get(id))
    }, (error) => this.logger?.()?.warn?.('memory: file cleanup deferred: ' + error.message))
  }

  /**
   * Cold-spill the oldest eligible records of one pool until hot usage reaches
   * `targetRatio` of the pool capacity. No LLM is involved.
   * @param {{workspaceKey: string, scope: 'session'|'workspace', sessionId?: string, targetRatio?: number, minAgeMs?: number, limit?: number}} request - Pool and target.
   * @returns {{before: object, targetTokens: number, coldMoved: string[], freedTokens: number}} Report.
   */
  compressCold(request) {
    const scope = MEMORY_SCOPES.includes(request.scope) ? request.scope : 'workspace'
    const filter = {
      workspaceKey: request.workspaceKey,
      scope,
      ...scope === 'session' && request.sessionId !== undefined ? { sessionId: request.sessionId } : {},
    }
    const facets = this.facets(filter)
    const capacity = scope === 'session' ? (facets.sessionCapacityTokens ?? this.sessionCapacityTokens) : facets.capacityTokens
    const hot = Number(facets.hotTokens ?? facets.tokens) || 0
    const targetRatio = Math.min(Math.max(Number(request.targetRatio) || 0.6, 0.01), 0.95)
    const targetTokens = Math.floor(capacity * targetRatio)
    const needed = Math.max(0, hot - targetTokens)
    const report = { before: { hot, capacity, ratio: capacity > 0 ? hot / capacity : 0 }, targetTokens, coldMoved: [], freedTokens: 0 }
    if (needed === 0) return report
    const minAgeMs = Number.isFinite(request.minAgeMs) ? request.minAgeMs : 60 * 60 * 1000
    const cutoff = Date.now() - minAgeMs
    const moveCap = Math.min(Math.max(Number(request.limit) || 2000, 1), 5000)
    // list() clamps to 100 rows, so drain in bounded batches until the target.
    while (report.freedTokens < needed && report.coldMoved.length < moveCap) {
      const batch = this.list({ ...filter, cold: 0, sort: 'oldest', limit: 100, includeExpired: true })
        .filter((card) => card.status !== 'pinned' && card.kind !== 'open-thread' && (card.updatedAt ?? 0) < cutoff)
      if (batch.length === 0) break
      let movedInBatch = 0
      for (const card of batch) {
        if (report.freedTokens >= needed || report.coldMoved.length >= moveCap) break
        const updated = this.archiveCold(card.id)
        if (updated === undefined) continue
        report.coldMoved.push(card.id)
        report.freedTokens += card.tokens
        movedInBatch += 1
      }
      if (movedInBatch === 0) break
    }
    return report
  }

  /**
   * Delete cold records/files above a token budget (oldest first).
   * @param {{workspaceKey: string, scope?: 'session'|'workspace', sessionId?: string, keepTokens: number}} request - GC request.
   * @returns {{removed: string[], freedTokens: number}} Report.
   */
  gcCold(request) {
    const keepTokens = Math.max(0, Number(request.keepTokens) || 0)
    const filter = { workspaceKey: request.workspaceKey, cold: 1 }
    if (MEMORY_SCOPES.includes(request.scope)) filter.scope = request.scope
    if (filter.scope === 'session' && request.sessionId !== undefined) filter.sessionId = request.sessionId
    const removed = []
    let freed = 0
    let coldTotal = Number(this.facets(filter).coldTokens) || 0
    const report = { removed, freedTokens: 0 }
    // list() clamps to 100 rows, so drain the oldest cold rows in batches.
    while (coldTotal > keepTokens) {
      const rows = this.list({ ...filter, sort: 'oldest', limit: 100, includeExpired: true })
      if (rows.length === 0) break
      for (const card of rows) {
        if (coldTotal <= keepTokens) break
        const deleted = this.removeRecord(card.id, true)
        if (deleted === undefined) continue
        removed.push(card.id)
        coldTotal -= deleted.tokens
        freed += deleted.tokens
      }
    }
    report.freedTokens = freed
    return report
  }

  /**
   * Record one compression run for observability.
   * @param {{sessionId?: string, level: string, strategy: string, beforeHot: number, afterHot: number, coldMoved: number, digests: number, llmCalls: number, errors?: string[]}} entry - Run summary.
   * @returns {void}
   */
  recordCompression(entry) {
    this.database().prepare(`
      INSERT INTO compression_runs (session_id, level, strategy, before_hot, after_hot, cold_moved, digests, llm_calls, errors, created_at, attempts_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(entry.sessionId ?? '', entry.level, entry.strategy, entry.beforeHot, entry.afterHot, entry.coldMoved, entry.digests, entry.llmCalls, (entry.errors ?? []).join('; '), Date.now(), JSON.stringify(entry.attempts ?? []))
  }

  /**
   * Compression history summary for one session (or the whole workspace).
   * @param {string} [sessionId] - Optional session filter.
   * @param {number} [limit] - Recent runs to return.
   * @returns {{count: number, last?: object, recent: object[]}} Summary.
   */
  compressionStats(sessionId, limit = 5) {
    const db = this.database()
    const rows = sessionId === undefined
      ? db.prepare('SELECT * FROM compression_runs ORDER BY created_at DESC LIMIT ?').all(limit)
      : db.prepare('SELECT * FROM compression_runs WHERE session_id = ? ORDER BY created_at DESC LIMIT ?').all(sessionId, limit)
    const total = sessionId === undefined
      ? db.prepare('SELECT COUNT(*) AS count FROM compression_runs').get().count
      : db.prepare('SELECT COUNT(*) AS count FROM compression_runs WHERE session_id = ?').get(sessionId).count
    const recent = rows.map((row) => ({
      level: row.level,
      strategy: row.strategy,
      beforeHot: row.before_hot,
      afterHot: row.after_hot,
      coldMoved: row.cold_moved,
      digests: row.digests,
      llmCalls: row.llm_calls,
      attempts: JSON.parse(row.attempts_json),
      errors: row.errors,
      createdAt: row.created_at,
    }))
    return { count: total, last: recent[0], recent }
  }

  /** Facet counts and capacity accounting for one workspace. */
  facets(filter = {}) {
    const db = this.database()
    const { clauses, params } = this.workspaceClause(filter)
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    // One table pass: aggregate by the few dimensions the callers need, then
    // fold the groups in JS. Reading the table 7 times was the hot cost.
    const rows = db.prepare(`
      SELECT kind, status, scope, cold,
        COUNT(*) AS count,
        COALESCE(SUM(tokens), 0) AS tokens,
        COALESCE(SUM(bytes), 0) AS bytes,
        MIN(created_at) AS oldest,
        MAX(updated_at) AS newest
      FROM records ${where}
      GROUP BY kind, status, scope, cold
    `).all(...params)
    let count = 0
    let tokens = 0
    let bytes = 0
    let coldCount = 0
    let coldTokens = 0
    let oldest
    let newest
    const byKind = {}
    const byKindTokens = {}
    const byStatus = {}
    const levels = {}
    for (const row of rows) {
      const rowCount = Number(row.count)
      const rowTokens = Number(row.tokens)
      count += rowCount
      tokens += rowTokens
      bytes += Number(row.bytes)
      if (Number(row.cold) === 1) { coldCount += rowCount; coldTokens += rowTokens }
      byKind[row.kind] = (byKind[row.kind] ?? 0) + rowCount
      byKindTokens[row.kind] = (byKindTokens[row.kind] ?? 0) + rowTokens
      byStatus[row.status] = (byStatus[row.status] ?? 0) + rowCount
      const level = row.scope === 'session' ? 'l2' : 'l3'
      levels[level] = { count: (levels[level]?.count ?? 0) + rowCount, tokens: (levels[level]?.tokens ?? 0) + rowTokens }
      if (oldest === undefined || Number(row.oldest) < oldest) oldest = Number(row.oldest)
      if (newest === undefined || Number(row.newest) > newest) newest = Number(row.newest)
    }
    return {
      count,
      tokens,
      bytes,
      coldCount,
      coldTokens,
      hotCount: count - coldCount,
      hotTokens: Math.max(0, tokens - coldTokens),
      levels,
      capacityTokens: this.capacityTokens,
      sessionCapacityTokens: this.sessionCapacityTokens,
      byKind,
      byKindTokens,
      byStatus,
      oldest,
      newest,
    }
  }

  /**
   * Bounded markdown catalog: pinned records, open threads, recent records and
   * a one-line capacity footer. The caller supplies the budget so the policy
   * layer owns prompt-space allocation.
   */
  catalog(request = {}) {
    const scopes = Array.isArray(request.scopes)
      ? request.scopes.filter((scope) => MEMORY_SCOPES.includes(scope))
      : MEMORY_SCOPES.includes(request.scope) ? [request.scope] : undefined
    const filter = {
      workspaceKey: request.workspaceKey,
      cold: 0,
      ...scopes === undefined ? {} : { scopes },
      ...scopes !== undefined && request.sessionId !== undefined ? { sessionId: request.sessionId } : {},
    }
    const capacityTokens = (scopes ?? ['workspace']).reduce((sum, scope) => sum + (scope === 'session' ? this.sessionCapacityTokens : this.capacityTokens), 0)
    const maxChars = Math.max(400, request.maxChars ?? 2400)
    // Scale the catalog depth with the caller's prompt budget instead of always
    // showing a fixed 18 cards: a 2.4k-char default stays as before, larger
    // profile budgets get more pinned/open/recent cards, and the final clip
    // still enforces maxChars.
    const cardBudget = Math.max(8, Math.min(48, Math.floor(maxChars / 160)))
    const pinnedLimit = Math.max(6, Math.min(12, Math.floor(cardBudget * 0.3)))
    const openLimit = Math.max(4, Math.min(8, Math.floor(cardBudget * 0.2)))
    const recentLimit = Math.max(8, Math.min(36, cardBudget - pinnedLimit - openLimit))
    const sections = []
    // Footer accounting is hot+cold: compute it without the cold:0 filter so
    // cold records are still reported; listings above stay hot-only.
    const facets = this.facets({ ...filter, cold: undefined })
    const pinned = this.list({ ...filter, status: 'pinned', limit: pinnedLimit, includeStatus: true })
    const open = this.list({ ...filter, status: 'open', limit: openLimit })
    const recent = this.list({ ...filter, limit: recentLimit })
    const seen = new Set()
    const line = (card) => {
      if (seen.has(card.id)) return ''
      seen.add(card.id)
      const when = clipText(card.useWhen.length > 0 ? card.useWhen : card.summary, 110)
      return `- ${card.id} · ${clipText(card.title, 90)} · ${when}`
    }
    const pushSection = (title, cards) => {
      const lines = cards.map(line).filter((entry) => entry.length > 0)
      if (lines.length > 0) sections.push(`${title}:\n${lines.join('\n')}`)
    }
    pushSection('Pinned', pinned)
    pushSection('Open threads', open)
    pushSection('Recent', recent)
    if (sections.length === 0 && (facets.hotCount ?? 0) + (facets.coldCount ?? 0) === 0) {
      return 'Memory catalog: no archived records in the enabled extra-context levels yet.'
    }
    const header = [
      '## Memory catalog',
      'Earlier context is archived here. When needed and not already available, search with `memory_search`; use a sufficient preview or open a record for details. Write durable decisions with `memory_write`.',
      '',
    ].join('\n')
    const levelLabel = (scopes ?? ['workspace']).map((scope) => (scope === 'session' ? 'L2 session-private' : 'L3 workspace-shared')).join(' + ')
    const coldNote = facets.coldCount > 0 ? `, ${facets.coldCount} cold records (${facets.coldTokens} tokens, retrievable via memory_open)` : ''
    const footer = `\nCapacity (hot): ${facets.hotTokens} / ${capacityTokens} tokens across ${facets.hotCount} records${coldNote} (${levelLabel}).`
    let text = `${header}${sections.join('\n\n')}${footer}`
    if (text.length > maxChars) text = `${text.slice(0, maxChars - 40)}\n… (catalog clipped; use memory_search)`
    return text
  }

  /**
   * Read one session's enabled cache levels. Sticky: once a level is on it
   * stays on; sessions without a stored row inherit the deployment default.
   * @param {string} sessionId - Session whose levels are read.
   * @returns {{l2: boolean, l3: boolean}} Enabled levels.
   */
  getLevels(sessionId) {
    const row = this.#prepareSearch(this.database(), 'SELECT l2, l3 FROM session_settings WHERE session_id = ?').get(sessionId)
    if (row !== undefined) return memoryLevelsFromRow(row)
    return { ...this.defaultLevels }
  }

  /**
   * Enable one cache level for a session. Enabling is idempotent and sticky:
   * there is deliberately no way to disable a level once on.
   * @param {string} sessionId - Session whose level turns on.
   * @param {'l2' | 'l3'} level - Level to enable.
   * @returns {{l2: boolean, l3: boolean}} Enabled levels after the change.
   */
  enableLevel(sessionId, level) {
    if (!MEMORY_LEVELS.includes(level)) throw new TypeError(`memory: unknown cache level "${level}"`)
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new TypeError('memory: session id is required')
    const db = this.database()
    const row = this.#prepareSearch(db, 'SELECT l2, l3, updated_at FROM session_settings WHERE session_id = ?').get(sessionId)
    const current = row !== undefined ? memoryLevelsFromRow(row) : { ...this.defaultLevels }
    const next = { l2: current.l2 || level === 'l2', l3: current.l3 || level === 'l3' }
    const now = Date.now()
    const refreshWindowMs = Math.max(60_000, Math.floor(this.settingsTtlMs / 2))
    if (
      row !== undefined
      && current.l2 === next.l2
      && current.l3 === next.l3
      && Number.isFinite(row.updated_at)
      && (now - Number(row.updated_at)) < refreshWindowMs
    ) {
      return current
    }
    db.prepare(`
      INSERT INTO session_settings (session_id, mode, l2, l3, updated_at) VALUES (?, 'off', ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET l2 = MAX(session_settings.l2, excluded.l2), l3 = MAX(session_settings.l3, excluded.l3), updated_at = excluded.updated_at
    `).run(sessionId, next.l2 ? 1 : 0, next.l3 ? 1 : 0, now)
    return this.getLevels(sessionId)
  }

  /**
   * Legacy single-mode view over the sticky levels.
   * @param {string} sessionId - Session whose mode is derived.
   * @returns {'off' | 'session' | 'workspace'} Derived mode (L3 wins).
   */
  getMode(sessionId) {
    const levels = this.getLevels(sessionId)
    const scope = memoryCaptureScope(levels)
    if (scope === undefined) return 'off'
    return scope === 'session' ? 'session' : 'workspace'
  }

  /**
   * Legacy mode setter: maps a mode onto sticky levels.
   * @param {string} sessionId - Session whose levels change.
   * @param {'off' | 'session' | 'workspace'} mode - Legacy mode value.
   * @returns {'off' | 'session' | 'workspace'} Derived mode.
   */
  setMode(sessionId, mode) {
    if (!MEMORY_MODES.includes(mode)) throw new TypeError(`memory: unknown extra-context mode "${mode}"`)
    if (mode === 'session') this.enableLevel(sessionId, 'l2')
    if (mode === 'workspace') this.enableLevel(sessionId, 'l3')
    return this.getMode(sessionId)
  }

  /**
   * Record one L1 eviction batch in the audit table.
   * @param {{sessionId: string, start: number, end: number, recordId: string, shadowedTokens: number}} entry - Eviction facts.
   * @returns {void}
   */
  recordEviction(entry) {
    this.database().prepare(`
      INSERT OR REPLACE INTO l1_evictions (session_id, start_seq, end_seq, record_id, shadowed_tokens, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(entry.sessionId, entry.start, entry.end, entry.recordId, entry.shadowedTokens, Date.now())
  }

  /** Aggregate L1 eviction counters. @returns {{count: number, tokens: number}} */
  evictionStats(sessionId) {
    const row = sessionId === undefined
      ? this.database().prepare('SELECT COUNT(*) AS count, COALESCE(SUM(shadowed_tokens), 0) AS tokens FROM l1_evictions').get()
      : this.database().prepare('SELECT COUNT(*) AS count, COALESCE(SUM(shadowed_tokens), 0) AS tokens FROM l1_evictions WHERE session_id = ?').get(sessionId)
    return { count: row?.count ?? 0, tokens: row?.tokens ?? 0 }
  }

  /** Remove a record after atomically committing the index deletion. */
  removeRecord(id, coldOnly = false, filter = {}) {
    const db = this.database()
    return withFileTransaction(this.root, db, (stage) => {
      const { clauses, params } = this.workspaceClause(filter)
      const where = clauses.length > 0 ? ` AND ${clauses.join(' AND ')}` : ''
      const row = db.prepare(`SELECT rowid, path, cold, tokens FROM records WHERE id = ?${where}`).get(id, ...params)
      if (row === undefined || (coldOnly && Number(row.cold) !== 1)) return undefined
      stage('delete', id, row.path, null)
      db.prepare('DELETE FROM records_fts WHERE rowid = ?').run(row.rowid)
      db.prepare('DELETE FROM record_terms WHERE record_id = ?').run(id)
      db.prepare('DELETE FROM records WHERE id = ?').run(id)
      return { tokens: Number(row.tokens) }
    }, (error) => this.logger?.()?.warn?.('memory: file cleanup deferred: ' + error.message))
  }

  /** Remove one record and its index projection. */
  forget(id, filter = {}) {
    return this.removeRecord(id, false, filter) !== undefined
  }

  /**
   * Update lifecycle status; `pinned` also pins the record in the catalog.
   * Rewrites the record file so the human-readable frontmatter never disagrees
   * with the index (files are documented as the source of truth for content).
   */
  setStatus(id, status, filter = {}) {
    if (!MEMORY_STATUSES.includes(status)) throw new Error(`memory: unknown status "${status}"`)
    const record = this.get(id, filter)
    if (record === undefined) return undefined
    return this.write({ ...record, id, status, createdAt: record.createdAt, body: record.body }, { expectedPath: record.path, expectedRevision: record.revision })
  }

  /** Compare-and-swap only card fields; a late model response cannot recreate a record. */
  patchCard(id, patch, { expectedRevision } = {}) {
    if (!Number.isSafeInteger(expectedRevision)) throw new TypeError('memory: expectedRevision is required')
    const allowed = ['title', 'summary', 'useWhen', 'kind', 'tags']
    if (Object.keys(patch).some(key => !allowed.includes(key))) throw new TypeError('memory: unsupported card patch field')
    const record = this.get(id)
    if (record === undefined) return { status: 'missing' }
    if (record.revision !== expectedRevision) return { status: 'conflict', revision: record.revision }
    try {
      return { status: 'updated', record: this.write({ ...record, ...patch }, { expectedPath: record.path, expectedRevision }) }
    } catch (error) {
      if (error.code === 'MEMEX_CONFLICT') return { status: 'conflict' }
      throw error
    }
  }

  /** Record read usage for ranking later. */
  markRead(ids) {
    const statement = this.database().prepare('UPDATE records SET read_count = read_count + 1, last_read_at = ? WHERE id = ?')
    const now = Date.now()
    let count = 0
    for (const id of ids) count += Number(statement.run(now, id).changes ?? 0)
    return count
  }

  /** Whether this compaction already has a record. */
  wasArchived(sessionId, compactionId, options = {}) {
    const id = this.database().prepare('SELECT record_id FROM archived_compactions WHERE session_id = ? AND compaction_id = ?')
      .get(sessionId, compactionId)?.record_id
    if (id === undefined || !options.requireComplete) return id
    const record = this.get(id)
    const expected = record?.provenance?.shadowedEventCount
    const expectedSeqs = record?.provenance?.shadowedSeqs
    if (record?.provenance?.archiveIntegrityVersion !== 2 || !Number.isSafeInteger(expected) || expected <= 0 || !Array.isArray(expectedSeqs) || expectedSeqs.length !== expected || new Set(expectedSeqs).size !== expected) return undefined
    const sequences = new Set(this.listContextEvents(id).filter((event) => event.attachments.some((item) => item?.rawEvent !== undefined)).map((event) => event.sequence))
    return sequences.size === expected && expectedSeqs.every((seq) => sequences.has(seq)) ? id : undefined
  }

  /** Persist an archived compaction and its idempotency marker. */
  archiveRegion(input) {
    return this.write(input.record, { archive: { sessionId: input.sessionId, compactionId: input.compactionId, events: input.events } })
  }

  /** No-op hook: SQLite WAL commits synchronously enough for this store. */
  flush() {}
}

/** Escape a term for a regex boundary test. */
function escapeTerm(term) {
  return term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Whether one lowercased query term occurs in a lowercased text.
 *
 * ASCII identifier-ish terms use word boundaries so `inc-1` does not match the
 * prefix of `inc-161` (a real ranking bug for id queries); punctuation/CJK terms
 * keep substring semantics (CJK has no word boundaries, quotes/paths are exact).
 */
export function longestCommonPrefix(left, right) {
  const limit = Math.min(left.length, right.length)
  let index = 0
  while (index < limit && left[index] === right[index]) index += 1
  return index
}

/**
 * Exact-or-morphology-lite term match: English inflections such as
 * decide/decision or rotate/rotation share a >=4-char prefix. Deliberately
 * conservative (no short terms, no wildcards) so it only helps cold
 * natural-language recall instead of broadening ordinary keyword matching.
 */
function termMatchesLoose(text, term) {
  if (termMatchesText(text, term)) return true
  if (term.length < 5 || !/[a-z]/.test(term) || /[^\x00-\x7f]/.test(term)) return false
  for (const match of text.matchAll(/[a-z][a-z0-9_.:/-]{2,}/g)) {
    const word = match[0]
    if (Math.abs(word.length - term.length) > 4) continue
    const prefix = longestCommonPrefix(term, word)
    if (prefix >= Math.max(4, Math.floor(Math.min(term.length, word.length) * 0.5))) return true
  }
  return false
}

function termMatchesText(text, term) {
  if (text.length === 0 || term.length === 0) return false
  if (/^[a-z0-9][a-z0-9_-]*$/.test(term)) {
    return new RegExp(`(?<![a-z0-9])${escapeTerm(term)}(?![a-z0-9])`).test(text)
  }
  return text.includes(term)
}

/** Build the searchable tag text from a tag facet object. */
export function tagsText(tags) {
  const parts = []
  for (const [key, value] of Object.entries(tags ?? {})) {
    if (Array.isArray(value)) parts.push(key, ...value.map(String))
    else if (typeof value === 'string' || typeof value === 'number') parts.push(key, String(value))
  }
  return parts.join(' ')
}

/** Parse JSON columns tolerantly. */
function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return {}
  }
}

/**
 * Split a human query into literal terms. Queries are data, never FTS syntax:
 * quoting and boolean operators are treated as text.
 */
function normalizeTerms(query) {
  return String(query ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .split(' ')
    .map((term) => term.replaceAll('"', ''))
    .filter((term) => term.length > 0)
    .slice(0, 8)
}

/** Escape a literal string for use inside a RegExp. */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Clamp a caller limit to a safe range. */
function clampLimit(value, fallback) {
  if (!Number.isSafeInteger(value) || value <= 0) return fallback
  return Math.min(value, 100)
}
