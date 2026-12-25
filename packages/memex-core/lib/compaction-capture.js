/**
 * Compaction boundary event parser, structured continuity-state extractor,
 * active L2 session bridge, and traceable compaction ledger (W1-1, W1-2).
 *
 * Bridges raw host transcripts (Claude Code JSONL, OpenAI Codex rollout JSONL,
 * or plain role blocks) into:
 *   1. Deterministic checksummed `canonicalContextEvent` rows (`context_events`)
 *   2. Explicit compaction boundary receipts (`capturedCount`, `unarchivedItems`
 *      so skipped/malformed/attachment-only items are never silently lost)
 *   3. Compact continuity cards (`user_constraint`, `rejected_option`,
 *      `verified_receipt`, `hypothesis_or_plan`) linked to the source archive
 *
 * @module @qiuxu/memex-core/compaction-capture
 */
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { MEMORY_TEXT_LIMITS, containsSensitive } from '../index.js'
import { canonicalContextEvent, checksumContextEvent } from './context-events.js'
import { resolveGitHeadCommitSync } from './epistemic-contract.js'
import {
  isPidAlive,
  prepareCachedStatement,
  sha256FileSync,
  sha256Hex,
  withExclusiveFileLockSync,
  writeAtomicFileSync,
} from './runtime-primitives.js'

const SESSION_LEASE_TTL_MS = 12 * 60 * 60 * 1000 // 12 hours
const LEASE_LOCK_STALE_MS = 5000

function leaseFilePath(root, workspaceKey) {
  return join(root, 'sessions', String(workspaceKey), 'active-client-sessions.json')
}

function withLeaseLock(filePath, fn) {
  return withExclusiveFileLockSync(`${filePath}.lock`, fn, {
    timeoutMs: 2500,
    staleMs: LEASE_LOCK_STALE_MS,
    pollMs: 4,
  })
}

function readLeaseMap(filePath, nowMs = Date.now()) {
  if (!existsSync(filePath)) return {}
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const active = {}
    for (const [sid, entry] of Object.entries(parsed)) {
      if (
        entry
        && typeof entry === 'object'
        && typeof entry.updatedAt === 'number'
        && (nowMs - entry.updatedAt) <= SESSION_LEASE_TTL_MS
        && (entry.ownerPid === undefined || isPidAlive(entry.ownerPid))
      ) {
        active[sid] = entry
      }
    }
    return active
  } catch {
    return {}
  }
}

function writeLeaseMapAtomic(filePath, map) {
  writeAtomicFileSync(filePath, `${JSON.stringify(map, null, 2)}\n`, {
    defaultMode: 0o600,
    dirMode: 0o700,
    tmpPrefix: '.memex-lease',
  })
}

/**
 * Register or refresh an active client session for `(root, workspaceKey, agent)`
 * under a cross-process exclusive lockfile so concurrent hook invocations never
 * clobber each other, and optional `ownerPid` auto-prunes crashed client sessions.
 */
export function registerActiveClientSession({ root, workspaceKey, sessionId, agent = 'claude-code', ownerPid, nowMs = Date.now() }) {
  if (!root || !workspaceKey || typeof sessionId !== 'string' || !sessionId.trim()) return
  const filePath = leaseFilePath(root, workspaceKey)
  withLeaseLock(filePath, () => {
    const map = readLeaseMap(filePath, nowMs)
    map[sessionId.trim()] = {
      sessionId: sessionId.trim(),
      agent,
      ...(Number.isSafeInteger(ownerPid) && ownerPid > 0 ? { ownerPid } : {}),
      updatedAt: nowMs,
    }
    writeLeaseMapAtomic(filePath, map)
  })
}

export function unregisterActiveClientSession({ root, workspaceKey, sessionId, nowMs = Date.now() }) {
  if (!root || !workspaceKey || typeof sessionId !== 'string' || !sessionId.trim()) return
  const filePath = leaseFilePath(root, workspaceKey)
  if (!existsSync(filePath)) return
  withLeaseLock(filePath, () => {
    const map = readLeaseMap(filePath, nowMs)
    delete map[sessionId.trim()]
    if (Object.keys(map).length === 0) {
      rmSync(filePath, { force: true })
    } else {
      writeLeaseMapAtomic(filePath, map)
    }
  })
}

/**
 * Resolve the active client L2 session ONLY when unambiguous (exactly 1 active
 * session lease for that workspace + agent). If 0 or >=2 concurrent sessions
 * are active, returns `null` so concurrent private sessions never cross-read.
 */
export function resolveUnambiguousClientSession({ root, workspaceKey, agent = 'claude-code', nowMs = Date.now() }) {
  if (!root || !workspaceKey) return null
  const map = readLeaseMap(leaseFilePath(root, workspaceKey), nowMs)
  const matching = Object.values(map).filter((entry) => !agent || entry.agent === agent)
  if (matching.length !== 1) return null
  return matching[0].sessionId
}

/**
 * Parse Claude Code JSONL, Codex rollout JSONL, or plain Markdown turn text
 * into checksummed canonical events + explicit unarchived gap records.
 */
export function parseHostTranscriptToCanonicalEvents(rawText, { sessionId, recordId = 'compaction', redactSensitive = true } = {}) {
  const text = String(rawText ?? '')
  const trimmed = text.trim()
  if (!trimmed) {
    return { format: 'empty', events: [], unarchivedItems: [{ index: 0, reason: 'empty_transcript' }] }
  }

  const lines = trimmed.split('\n')
  const looksLikeJsonl = lines[0].trim().startsWith('{')
  const events = []
  const unarchivedItems = []
  let seq = 0

  const pushEvent = (fields, rawObj) => {
    const contentStr = typeof fields.content === 'string' ? fields.content : JSON.stringify(fields.content ?? '')
    if (redactSensitive && containsSensitive(contentStr)) {
      unarchivedItems.push({ sequence: seq + 1, role: fields.role ?? 'unknown', reason: 'sensitive_content_skipped' })
      return
    }
    if (contentStr.length > MEMORY_TEXT_LIMITS.body) {
      unarchivedItems.push({ sequence: seq + 1, role: fields.role ?? 'unknown', reason: 'oversized_event_clipped', originalChars: contentStr.length })
    }
    seq += 1
    const base = canonicalContextEvent({
      id: `${recordId}:${seq}:${fields.blockIndex ?? 0}`,
      sequence: seq,
      blockIndex: fields.blockIndex ?? 0,
      role: fields.role,
      type: fields.type,
      sessionId,
      recordId,
      content: contentStr.slice(0, MEMORY_TEXT_LIMITS.body),
      contentFormat: fields.contentFormat ?? 'text',
      toolName: fields.toolName,
      toolCallId: fields.toolCallId,
      toolArguments: fields.toolArguments,
      attachments: [...(rawObj !== undefined ? [{ rawEvent: rawObj }] : []), ...(fields.isError ? [{ isError: true }] : [])],
      createdAt: fields.createdAt ?? seq,
    })
    events.push({ ...base, checksum: checksumContextEvent(base) })
  }

  if (looksLikeJsonl) {
    let parsedJsonLines = 0
    for (const [lineIdx, rawLine] of lines.entries()) {
      const line = rawLine.trim()
      if (!line) continue
      let obj
      try {
        obj = JSON.parse(line)
        parsedJsonLines += 1
      } catch {
        unarchivedItems.push({ line: lineIdx + 1, reason: 'malformed_jsonl_line' })
        continue
      }

      const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : (Number.isFinite(obj.createdAt) ? obj.createdAt : lineIdx + 1)
      const createdAt = Number.isFinite(ts) ? ts : lineIdx + 1

      // Format A: Claude Code transcript row `{ type: 'user'|'assistant', message: { role, content } }`
      const msg = obj.message ?? (obj.role ? obj : null)
      if (msg && (msg.role || obj.type)) {
        const rawRole = msg.role ?? obj.type
        const role = ['system', 'user', 'assistant', 'tool'].includes(rawRole) ? rawRole : 'assistant'
        if (typeof msg.content === 'string') {
          pushEvent({ role, type: 'message', content: msg.content, createdAt }, obj)
          continue
        }
        if (Array.isArray(msg.content)) {
          for (const [bIdx, block] of msg.content.entries()) {
            if (!block || typeof block !== 'object') continue
            if (block.type === 'text') {
              pushEvent({ role, type: 'message', content: String(block.text ?? ''), blockIndex: bIdx, createdAt }, bIdx === 0 ? obj : undefined)
            } else if (block.type === 'tool_use' || block.type === 'tool-call' || block.type === 'function_call') {
              pushEvent({
                role: 'assistant',
                type: 'tool_call',
                toolName: block.name ?? block.toolName,
                toolCallId: block.id ?? block.call_id,
                toolArguments: block.input ?? block.arguments ?? {},
                content: JSON.stringify(block.input ?? block.arguments ?? {}),
                contentFormat: 'json',
                blockIndex: bIdx,
                createdAt,
              }, bIdx === 0 ? obj : undefined)
            } else if (block.type === 'tool_result' || block.type === 'tool-result' || block.type === 'function_call_output') {
              const outContent = typeof block.content === 'string'
                ? block.content
                : Array.isArray(block.content)
                  ? block.content.map((c) => (typeof c?.text === 'string' ? c.text : JSON.stringify(c))).join('\n')
                  : JSON.stringify(block.output ?? block.content ?? '')
              pushEvent({
                role: 'tool',
                type: 'tool_result',
                toolCallId: block.tool_use_id ?? block.id ?? block.call_id,
                content: outContent,
                isError: Boolean(block.is_error || obj.is_error),
                blockIndex: bIdx,
                createdAt,
              }, bIdx === 0 ? obj : undefined)
            } else if (block.type === 'image' || block.type === 'document' || block.source?.type === 'base64') {
              unarchivedItems.push({ line: lineIdx + 1, blockIndex: bIdx, reason: `external_or_binary_attachment:${block.type ?? 'binary'}` })
            } else if (block.type === 'thinking') {
              // Internal thinking blocks skipped without counting as user-facing omission
            } else {
              unarchivedItems.push({ line: lineIdx + 1, blockIndex: bIdx, reason: `unsupported_block_type:${block.type ?? 'unknown'}` })
            }
          }
          continue
        }
      }

      // Format B: Codex rollout item `{ type: 'function_call' | 'function_call_output' }`
      if (obj.type === 'function_call') {
        pushEvent({
          role: 'assistant',
          type: 'tool_call',
          toolName: obj.name,
          toolCallId: obj.call_id ?? obj.id,
          toolArguments: obj.arguments ?? {},
          content: typeof obj.arguments === 'string' ? obj.arguments : JSON.stringify(obj.arguments ?? {}),
          contentFormat: 'json',
          createdAt,
        }, obj)
        continue
      }
      if (obj.type === 'function_call_output') {
        pushEvent({
          role: 'tool',
          type: 'tool_result',
          toolCallId: obj.call_id ?? obj.id,
          content: typeof obj.output === 'string' ? obj.output : JSON.stringify(obj.output ?? ''),
          isError: Boolean(obj.is_error),
          createdAt,
        }, obj)
        continue
      }

      unarchivedItems.push({ line: lineIdx + 1, reason: `unrecognized_event_envelope:${obj.type ?? 'object'}` })
    }
    if (parsedJsonLines > 0) {
      return { format: 'jsonl', events, unarchivedItems }
    }
  }

  // Format C: Plain text / Markdown role blocks (`User: ...`, `Assistant: ...`, `Tool: ...`)
  const roleRegex = /^(User|Assistant|System|Tool)\s*:\s*/gim
  const matches = [...text.matchAll(roleRegex)]
  if (matches.length > 0) {
    for (let i = 0; i < matches.length; i += 1) {
      const role = matches[i][1].toLowerCase()
      const start = matches[i].index + matches[i][0].length
      const end = i + 1 < matches.length ? matches[i + 1].index : text.length
      const seg = text.slice(start, end).trim()
      if (seg) pushEvent({ role, type: role === 'tool' ? 'tool_result' : 'message', content: seg, createdAt: i + 1 })
    }
    return { format: 'role_text', events, unarchivedItems }
  }

  pushEvent({ role: 'assistant', type: 'summary', content: trimmed, createdAt: 1 })
  return { format: 'raw_fallback', events, unarchivedItems }
}

// Only explicit sentence boundaries separate independent instructions.
// A dot inside a version or filename is part of the same clause.
export function constraintClauses(line) {
  return line.split(/(?<=[。；！？;])|(?<=[.!?])(?=\s)|(?<=[，,])(?=\s*(?:必须|要求|约束|务必|保持|兼容|不能破坏|取消约束|解除约束|撤销约束|废除约束|不要|严禁|禁止|否决|放弃|别用|\b(?:must(?:\s+not)?|require(?:d|ment)?|constraint|keep|do\s+not|never\s+use|retract\s+constraint|lift\s+constraint|drop\s+constraint)\b))/iu)
}

/**
 * Deterministically extract structured continuity items from canonical events
 * without calling an LLM:
 *   - `constraints`: explicit user requirements & hard boundaries
 *   - `rejectedOptions`: explicitly rejected approaches or failed command paths
 *   - `verifiedReceipts`: paired `tool_call` + `tool_result` with exitCode === 0 / PASS
 *   - `openThreads`: unresolved next steps / hypotheses (tagged `hypothesis_or_plan`)
 */
export function extractStructuredCompactionState(events) {
  const constraints = []
  const retractedConstraints = []
  const rejectedOptions = []
  const verifiedReceipts = []
  const openThreads = []

  const callsById = new Map()
  for (const ev of events) {
    if (ev.type === 'tool_call' && ev.toolCallId) {
      callsById.set(ev.toolCallId, ev)
    }
  }

  // One line per event header, plus continuation lines. Both the event
  // projection and the rendered transcript use this same, zero-based order.
  let nextLine = 0
  for (const ev of events) {
    const content = String(ev.content ?? '')
    const startLine = nextLine
    nextLine += 1 + (content.match(/\n/g)?.length ?? 0)
    const text = content.trim()
    if (!text) continue

    if (ev.role === 'user' && ev.type === 'message') {
      for (const [offset, rawLine] of content.split('\n').entries()) {
        for (const [clauseIndex, clause] of constraintClauses(rawLine).entries()) {
          const line = clause.trim()
          const transcriptLine = startLine + offset
          if (line.length < 6) continue
          if (/(?:取消约束|解除约束|撤销约束|废除约束|\bretract\s+constraint\b|\blift\s+constraint\b|\bdrop\s+constraint\b)/iu.test(line)) {
            const tailMatch = line.match(/(?:取消约束|解除约束|撤销约束|废除约束|constraint)\s*[:：]?\s*(.+)$/iu)
            const phrase = tailMatch ? tailMatch[1].replace(/[。.!！]+$/, '').trim() : ''
            // A named rule before an explanation is the target. Words in the
            // explanation (e.g. "keep") must not revoke unrelated requirements.
            const target = phrase.split(/：|:\s+/, 1)[0]
            const tokens = target.match(/[A-Za-z][A-Za-z0-9_.:/-]{2,}/g) ?? []
            retractedConstraints.push({ sequence: ev.sequence, transcriptLine, clauseIndex, text: line.slice(0, 400), tokens, phrase })
          } else if (/(?:不要|严禁|禁止|否决|放弃|别用|\bdo\s+not\b|\bmust\s+not\b|\bnever\s+use\b|\breject(?:ed)?\b)/iu.test(line)) {
            rejectedOptions.push({ sequence: ev.sequence, text: line.slice(0, 600) })
          } else if (/(?:必须|要求|约束|务必|保持|兼容|不能破坏|\bmust\b|\brequire(?:d|ment)?\b|\bconstraint\b|\bkeep\b)/iu.test(line)) {
            constraints.push({ sequence: ev.sequence, transcriptLine, clauseIndex, text: line.slice(0, 600) })
          }
        }
      }
    }

    if (ev.type === 'tool_result') {
      const pairedCall = ev.toolCallId ? callsById.get(ev.toolCallId) : undefined
      const flaggedError = Array.isArray(ev.attachments) && ev.attachments.some((a) => a?.isError === true || a?.rawEvent?.is_error === true)
      const exitMatch = text.match(/\bexit(?:\s+code)?\s*[=:]\s*(-?\d+)/i)
      const explicitExit = exitMatch
        ? Number(exitMatch[1])
        : (flaggedError
            ? 1
            : (/\b(?:0 fail|fail 0\b|all passed|\bOK\b|passed\b)/i.test(text) && !/\b(?:FAIL|Error:|AssertionError)\b/.test(text) ? 0 : undefined))
      if (explicitExit === 0 && !flaggedError) {
        verifiedReceipts.push({
          sequence: ev.sequence,
          toolCallId: ev.toolCallId ?? `seq-${ev.sequence}`,
          toolName: pairedCall?.toolName ?? 'tool',
          commandSummary: String(pairedCall?.content ?? '').slice(0, 240),
          outputExcerpt: text.slice(0, 500),
          exitCode: 0,
        })
      } else if (explicitExit !== undefined && explicitExit !== 0) {
        rejectedOptions.push({
          sequence: ev.sequence,
          text: `Failed tool execution (${pairedCall?.toolName ?? 'tool'}, exit=${explicitExit}): ${text.slice(0, 320)}`,
        })
      }
    }

    if (ev.role === 'assistant' && ev.type === 'message') {
      for (const rawLine of text.split('\n')) {
        const line = rawLine.trim()
        if (/^(?:TODO|FIXME|Next step|Pending|待办|下一步|未完成|暂定|推测)\s*[:：-]/iu.test(line)) {
          openThreads.push({ sequence: ev.sequence, text: line.slice(0, 500) })
        }
      }
    }
  }

  return {
    constraints: constraints.slice(-12),
    retractedConstraints: retractedConstraints.slice(-12),
    rejectedOptions: rejectedOptions.slice(-12),
    verifiedReceipts: verifiedReceipts.slice(-12),
    openThreads: openThreads.slice(-12),
  }
}

// An identifier is one target. A shared prefix does not revoke its siblings.
export function matchesConstraintRetraction(text, spec) {
  if (Array.isArray(spec.tokens) && spec.tokens.length) {
    const words = new Set(text.match(/[A-Za-z0-9_/-]+(?:[.:][A-Za-z0-9_/-]+)*/g) ?? [])
    return spec.tokens.some(token => typeof token === 'string' && words.has(token.replace(/[.:]+$/, '')))
  }
  return typeof spec.phrase === 'string' && spec.phrase.length >= 4 && text.includes(spec.phrase)
}

const UNSET_PREV_CARD = Symbol('unsetPrevCard')

/**
 * Unified rolling continuity ledger upsert shared by active user constraints
 * and rejected options / failed execution paths. Prevents O(epochs) pinned card
 * bloat, bounds items to 24 and derivedFrom links to 32, and avoids resurrecting
 * previously superseded ledger items after a full retraction.
 */
export function upsertRollingContinuityLedger(engine, {
  ledgerId,
  archiveRecordId,
  sessionId,
  sourceLabel = 'host-precompact',
  epoch = 1,
  kind,
  title,
  useWhen,
  constraintKind,
  ledgerKey,
  newItems = [],
  newRetractions = [],
  retractFilter = null,
  prevCard = UNSET_PREV_CARD,
} = {}) {
  if (!engine || !engine.store) {
    throw new TypeError('upsertRollingContinuityLedger: engine with store is required')
  }
  const effSession = sessionId ?? engine.sessionId
  if (typeof effSession !== 'string' || !effSession.trim()) {
    throw new TypeError('upsertRollingContinuityLedger: non-empty sessionId is required')
  }
  if (typeof ledgerId !== 'string' || !ledgerId.trim()) {
    throw new TypeError('upsertRollingContinuityLedger: non-empty ledgerId is required')
  }

  const incoming = Array.isArray(newItems) ? newItems : []
  const hasRetract = typeof retractFilter === 'function'
  if (incoming.length === 0 && !hasRetract) {
    return null
  }

  const scopeFilter = {
    workspaceKey: engine.workspaceKey,
    scopes: ['session'],
    sessionId: effSession,
  }
  const existingCard = prevCard === UNSET_PREV_CARD
    ? engine.store.get(ledgerId, scopeFilter)
    : prevCard

  const hasRetractions = Array.isArray(newRetractions) && newRetractions.length > 0
  if (!hasRetractions && incoming.length === 0 && (!existingCard || existingCard.status === 'superseded')) {
    return null
  }

  const normKey = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase()
  let items = (existingCard && existingCard.status !== 'superseded' && Array.isArray(existingCard.provenance?.rollingItems))
    ? [...existingCard.provenance.rollingItems]
    : []

  if (hasRetract) {
    items = items.filter(retractFilter)
  }

  const seen = new Set(items.map((it) => normKey(it?.text)))
  for (const entry of incoming) {
    const rawText = String(entry?.text ?? '')
    if (!rawText.trim()) continue
    const key = normKey(rawText)
    if (!seen.has(key)) {
      seen.add(key)
      items.push({
        epoch: entry?.epoch ?? epoch,
        sequence: entry?.sequence ?? 0,
        text: rawText,
      })
    }
  }

  const prevRetractions = Array.isArray(existingCard?.provenance?.retractedSpecs)
    ? existingCard.provenance.retractedSpecs
    : []
  const mergedRetractions = [
    ...prevRetractions,
    ...(Array.isArray(newRetractions)
      ? newRetractions.map((r) => ({
          epoch: r?.epoch ?? epoch,
          ...(Number.isSafeInteger(r?.transcriptLine)
            ? { transcriptLine: r.transcriptLine, clauseIndex: r.clauseIndex, archiveRecordId }
            : {}),
          tokens: Array.isArray(r?.tokens) ? r.tokens : [],
          phrase: typeof r?.phrase === 'string' ? r.phrase : '',
        }))
      : []),
  ].slice(-24)

  const boundedItems = items.slice(-24)
  const prevDerived = Array.isArray(existingCard?.links?.derivedFrom) ? existingCard.links.derivedFrom : []
  const derivedFrom = [...new Set([...prevDerived, ...(archiveRecordId ? [archiveRecordId] : [])])].slice(-32)

  if (boundedItems.length === 0) {
    // The very first batch can both introduce and retract a requirement.
    // Keep its suppression metadata even when there is no active card to pin.
    if (mergedRetractions.length > 0) {
      engine.store.write({
        ...existingCard,
        id: ledgerId,
        workspaceKey: engine.workspaceKey,
        workspace: engine.cwd,
        scope: 'session',
        sessionId: effSession,
        kind,
        title,
        status: 'superseded',
        body: '(all prior session constraints retracted)',
        summary: '(all prior session constraints retracted)',
        links: { derivedFrom },
        provenance: {
          ...existingCard?.provenance,
          rollingLedger: ledgerKey,
          rollingItems: [],
          retractedSpecs: mergedRetractions,
        },
      })
    } else if (existingCard && existingCard.status !== 'superseded') {
      engine.store.setStatus(ledgerId, 'superseded', scopeFilter)
    }
    return null
  }

  return engine.store.write({
    id: ledgerId,
    workspaceKey: engine.workspaceKey,
    workspace: engine.cwd,
    scope: 'session',
    sessionId: effSession,
    kind,
    status: 'pinned',
    trust: 'trusted',
    title,
    summary: boundedItems.map((it) => it.text).join(' | ').slice(0, 800),
    useWhen,
    body: boundedItems.map((it) => `- [epoch #${it.epoch}, seq ${it.sequence}] ${it.text}`).join('\n'),
    links: { derivedFrom },
    provenance: {
      source: sourceLabel,
      sourceSession: effSession,
      epistemicStatus: 'user_constraint',
      constraintKind,
      rollingLedger: ledgerKey,
      rollingItems: boundedItems,
      ...(mergedRetractions.length > 0 ? { retractedSpecs: mergedRetractions } : {}),
    },
  })
}

const SQL_MAX_COMPACTION_EPOCH = `
  SELECT COALESCE(MAX(CAST(json_extract(provenance_json, '$.compactionBoundary.epoch') AS INTEGER)), 0) AS maxEpoch
  FROM records
  WHERE workspace_key = ?
    AND scope = 'session'
    AND session_id = ?
    AND json_valid(provenance_json)
`

const SQL_STALE_OPEN_HYPOTHESES = `
  SELECT id FROM records
  WHERE workspace_key = ?
    AND scope = 'session'
    AND session_id = ?
    AND status = 'open'
    AND id != ?
    AND json_valid(provenance_json)
    AND json_extract(provenance_json, '$.rollingHypothesisCard') = 1
`

/**
 * Persist a compaction boundary atomically into `L2` (`scope: 'session'`):
 *   1. Stores the archive card + checksummed `context_events` + boundary ledger
 *   2. Emits consolidated rolling continuity cards (`user_constraint`, `rejected_option`,
 *      `verified_receipt`, `hypothesis_or_plan`) linked to the archive card.
 */
export function captureCompactionBoundary(engine, {
  rawTranscript,
  compactionId,
  sessionId,
  epoch,
  trigger = 'auto',
  sourceLabel = 'host-precompact',
} = {}) {
  if (!engine || !engine.store) throw new TypeError('captureCompactionBoundary: engine is required')
  const effSession = sessionId ?? engine.sessionId
  if (typeof effSession !== 'string' || !effSession.trim()) {
    throw new TypeError('captureCompactionBoundary: a non-empty sessionId is required for L2 compaction capture')
  }
  if (!engine.scopes.includes('session')) {
    throw new Error('captureCompactionBoundary: L2 (session scope) must be enabled')
  }

  const raw = String(rawTranscript ?? '')
  const digest = sha256Hex(raw)
  const effCompactionId = compactionId ?? `cmp-${digest.slice(0, 12)}`
  const archiveRecordId = `mem_${sha256Hex(`${sourceLabel}\0${engine.workspaceKey}\0${effSession}\0${effCompactionId}`).slice(0, 10)}`

  const parsed = parseHostTranscriptToCanonicalEvents(raw, {
    sessionId: effSession,
    recordId: archiveRecordId,
  })
  const extracted = extractStructuredCompactionState(parsed.events)

  const existingArchivedId = typeof engine.store.wasArchived === 'function'
    ? engine.store.wasArchived(effSession, effCompactionId)
    : undefined
  const existingArchive = existingArchivedId
    ? engine.store.get(existingArchivedId, { workspaceKey: engine.workspaceKey, scopes: ['session'], sessionId: effSession })
    : engine.store.get(archiveRecordId, { workspaceKey: engine.workspaceKey, scopes: ['session'], sessionId: effSession })
  if (existingArchive && existingArchive.provenance?.compactionId === effCompactionId) {
    const existingBoundary = existingArchive.provenance?.compactionBoundary
    if (existingBoundary?.sha256 && existingBoundary.sha256 !== digest) {
      throw new Error(`captureCompactionBoundary: compactionId "${effCompactionId}" already archived with different transcript content`)
    }
    return {
      archiveRecordId: existingArchive.id,
      derivedIds: [],
      boundary: existingBoundary ?? {
        compactionId: effCompactionId,
        epoch: Number(existingBoundary?.epoch ?? 1),
        trigger,
        format: parsed.format,
        sha256: digest,
        capturedEventsCount: parsed.events.length,
        unarchivedCount: parsed.unarchivedItems.length,
        unarchivedItems: parsed.unarchivedItems.slice(0, 32),
      },
      extractedCounts: {
        constraints: extracted.constraints.length,
        retractedConstraints: extracted.retractedConstraints.length,
        rejectedOptions: extracted.rejectedOptions.length,
        verifiedReceipts: extracted.verifiedReceipts.length,
        openThreads: extracted.openThreads.length,
      },
      idempotentReplay: true,
    }
  }

  let resolvedEpoch = epoch
  if (!Number.isSafeInteger(resolvedEpoch) || resolvedEpoch < 1) {
    if (existingArchive?.provenance?.compactionBoundary?.epoch) {
      resolvedEpoch = existingArchive.provenance.compactionBoundary.epoch
    } else if (typeof engine.store.database === 'function') {
      const row = prepareCachedStatement(engine.store.database(), SQL_MAX_COMPACTION_EPOCH).get(engine.workspaceKey, effSession)
      resolvedEpoch = Number(row?.maxEpoch ?? 0) + 1
    } else {
      resolvedEpoch = 1
    }
  }

  const boundaryMeta = {
    compactionId: effCompactionId,
    epoch: resolvedEpoch,
    trigger,
    format: parsed.format,
    sha256: digest,
    capturedEventsCount: parsed.events.length,
    unarchivedCount: parsed.unarchivedItems.length,
    unarchivedItems: parsed.unarchivedItems.slice(0, 32),
  }

  const summaryParts = [
    `Compaction epoch ${boundaryMeta.epoch} (${parsed.events.length} canonical events`,
    parsed.unarchivedItems.length > 0 ? `, ${parsed.unarchivedItems.length} unarchived spans flagged)` : ')',
    extracted.constraints.length > 0 ? ` · ${extracted.constraints.length} constraints` : '',
    extracted.retractedConstraints.length > 0 ? ` · ${extracted.retractedConstraints.length} retractions` : '',
    extracted.rejectedOptions.length > 0 ? ` · ${extracted.rejectedOptions.length} rejected/failed paths` : '',
    extracted.verifiedReceipts.length > 0 ? ` · ${extracted.verifiedReceipts.length} verified receipts` : '',
  ]

  const renderedTranscriptBody = parsed.events.length > 0
    ? parsed.events.map((e) => `[#${e.sequence} ${e.role}/${e.type}${e.toolName ? `:${e.toolName}` : ''}] ${e.content}`).join('\n').slice(0, MEMORY_TEXT_LIMITS.body)
    : raw.slice(0, MEMORY_TEXT_LIMITS.body)

  const archiveCard = engine.store.write({
    id: archiveRecordId,
    workspaceKey: engine.workspaceKey,
    workspace: engine.cwd,
    scope: 'session',
    sessionId: effSession,
    kind: 'episode',
    trust: 'untrusted',
    status: 'open',
    title: `Compaction boundary #${boundaryMeta.epoch} (${effSession.slice(0, 8)})`,
    summary: summaryParts.join('').slice(0, 900),
    useWhen: 'recover verbatim turns, tool outputs, or unarchived omission notices from an earlier compacted context window',
    body: renderedTranscriptBody || '(empty compaction span)',
    tags: { compaction: [String(trigger), `epoch-${boundaryMeta.epoch}`] },
    provenance: {
      source: sourceLabel,
      sessionId: effSession,
      sourceSession: effSession,
      compactionId: effCompactionId,
      archiveIntegrityVersion: 2,
      shadowedEventCount: parsed.events.length,
      shadowedSeqs: parsed.events.map((e) => e.sequence),
      compactionBoundary: boundaryMeta,
    },
  }, {
    archive: {
      sessionId: effSession,
      compactionId: effCompactionId,
      events: parsed.events,
    },
  })

  const derivedIds = []

  // R1 (unified): Rolling consolidated session constraint ledger with retraction support
  const rollingConstraintId = `mem_${sha256Hex(`rolling-constraints\0${engine.workspaceKey}\0${effSession}`).slice(0, 10)}`
  const retractions = extracted.retractedConstraints
  const retractFilter = retractions.length
    ? item => !retractions.some(ret => matchesConstraintRetraction(String(item?.text ?? ''), ret))
    : null
  const activeConstraints = extracted.constraints.filter(item => !retractions.some(ret => {
    const later = ret.transcriptLine > item.transcriptLine
      || (ret.transcriptLine === item.transcriptLine && ret.clauseIndex > item.clauseIndex)
    return later && matchesConstraintRetraction(item.text, ret)
  }))
  const constraintCard = upsertRollingContinuityLedger(engine, {
    ledgerId: rollingConstraintId,
    archiveRecordId,
    sessionId: effSession,
    sourceLabel,
    epoch: boundaryMeta.epoch,
    kind: 'decision',
    title: 'Active session constraints (rolling ledger)',
    useWhen: 'always check active user requirements and compatibility boundaries before continuing build work',
    constraintKind: 'requirement',
    ledgerKey: 'constraints',
    newItems: activeConstraints,
    newRetractions: extracted.retractedConstraints,
    retractFilter,
  })
  if (constraintCard) derivedIds.push(rollingConstraintId)

  // R1 (unified): Rolling consolidated rejected-options & failed-paths ledger
  const rollingRejectedId = `mem_${sha256Hex(`rolling-rejected\0${engine.workspaceKey}\0${effSession}`).slice(0, 10)}`
  const rejectedCard = upsertRollingContinuityLedger(engine, {
    ledgerId: rollingRejectedId,
    archiveRecordId,
    sessionId: effSession,
    sourceLabel,
    epoch: boundaryMeta.epoch,
    kind: 'incident',
    title: 'Rejected options & failed paths (rolling ledger)',
    useWhen: 'avoid re-proposing rejected designs or repeating failed commands after compaction',
    constraintKind: 'rejected_option',
    ledgerKey: 'rejected_options',
    newItems: extracted.rejectedOptions,
  })
  if (rejectedCard) derivedIds.push(rollingRejectedId)

  // R6: Auto-discover touched/tested worktree files (<= 8 files, <= 512 KiB) & Git HEAD to anchor verified receipts
  const autoGitHead = engine.cwd ? resolveGitHeadCommitSync(engine.cwd) : null
  const autoFileDigests = {}
  if (typeof engine.cwd === 'string' && engine.cwd.trim()) {
    const wsRoot = resolve(engine.cwd)
    const candidateRelPaths = new Set()
    for (const ev of parsed.events) {
      if (ev.type !== 'tool_call') continue
      const argsObj = ev.toolArguments && typeof ev.toolArguments === 'object' ? ev.toolArguments : {}
      for (const key of ['file_path', 'path', 'TargetFile', 'filePath', 'target_file']) {
        const val = argsObj[key]
        if (typeof val === 'string' && val.trim()) candidateRelPaths.add(val.trim())
      }
      const cmdStr = String(argsObj.command ?? argsObj.cmd ?? ev.content ?? '')
      for (const m of cmdStr.matchAll(/(?:^|[\s"'=])([A-Za-z0-9_./-]+\.(?:mjs|cjs|js|ts|tsx|jsx|py|rs|go|json|toml|yaml|yml))(?=$|[\s"'])/g)) {
        candidateRelPaths.add(m[1])
      }
    }
    for (const rawCandidate of candidateRelPaths) {
      if (Object.keys(autoFileDigests).length >= 8) break
      const absTarget = isAbsolute(rawCandidate) ? resolve(rawCandidate) : resolve(wsRoot, rawCandidate)
      const rel = relative(wsRoot, absTarget)
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue
      try {
        if (existsSync(absTarget)) {
          const st = statSync(absTarget)
          if (st.isFile() && st.size <= 512 * 1024) {
            autoFileDigests[rel] = sha256FileSync(absTarget)
          }
        }
      } catch {}
    }
  }
  const hasAutoDigests = Object.keys(autoFileDigests).length > 0

  for (const [idx, rec] of extracted.verifiedReceipts.slice(-4).entries()) {
    const vid = `mem_${sha256Hex(`${archiveRecordId}:receipt:${idx}:${rec.toolCallId}`).slice(0, 10)}`
    engine.store.write({
      id: vid,
      workspaceKey: engine.workspaceKey,
      workspace: engine.cwd,
      scope: 'session',
      sessionId: effSession,
      kind: 'artifact',
      status: 'active',
      trust: 'trusted',
      title: `Verified execution receipt: ${rec.toolName} (epoch #${boundaryMeta.epoch})`,
      summary: `exit=${rec.exitCode} · ${rec.commandSummary || rec.outputExcerpt}`.slice(0, 500),
      useWhen: 'verify which commands or tests actually executed and passed before compaction',
      body: `Tool: ${rec.toolName} (callId=${rec.toolCallId}, exitCode=${rec.exitCode})\nArgs: ${rec.commandSummary}\nOutput:\n${rec.outputExcerpt}`,
      links: { derivedFrom: [archiveRecordId] },
      provenance: {
        source: sourceLabel,
        sourceSession: effSession,
        epistemicStatus: 'verified_receipt',
        receipt: {
          toolName: rec.toolName,
          toolCallId: rec.toolCallId,
          exitCode: rec.exitCode,
          ...(autoGitHead ? { gitCommit: autoGitHead } : {}),
          ...(hasAutoDigests ? { fileDigests: autoFileDigests } : {}),
        },
      },
    })
    derivedIds.push(vid)
  }

  if (extracted.openThreads.length > 0) {
    const oid = `mem_${sha256Hex(`${archiveRecordId}:open`).slice(0, 10)}`
    if (typeof engine.store.database === 'function') {
      const staleOpenRows = prepareCachedStatement(engine.store.database(), SQL_STALE_OPEN_HYPOTHESES).all(engine.workspaceKey, effSession, oid)
      for (const r of staleOpenRows) {
        engine.store.setStatus(r.id, 'superseded', { workspaceKey: engine.workspaceKey, scopes: ['session'], sessionId: effSession })
      }
    }
    engine.store.write({
      id: oid,
      workspaceKey: engine.workspaceKey,
      workspace: engine.cwd,
      scope: 'session',
      sessionId: effSession,
      kind: 'open-thread',
      status: 'open',
      trust: 'untrusted',
      title: `Pending plans & unverified hypotheses (epoch #${boundaryMeta.epoch})`,
      summary: extracted.openThreads.map((o) => o.text).join(' | ').slice(0, 800),
      useWhen: 'track unfinished tasks and tentative hypotheses without mistaking them for completed facts',
      body: extracted.openThreads.map((o) => `- [seq ${o.sequence}] ${o.text}`).join('\n'),
      links: { derivedFrom: [archiveRecordId] },
      provenance: {
        source: sourceLabel,
        sourceSession: effSession,
        epistemicStatus: 'hypothesis_or_plan',
        rollingHypothesisCard: true,
      },
    })
    derivedIds.push(oid)
  }

  return {
    archiveRecordId: archiveCard.id,
    derivedIds,
    boundary: boundaryMeta,
    extractedCounts: {
      constraints: extracted.constraints.length,
      retractedConstraints: extracted.retractedConstraints.length,
      rejectedOptions: extracted.rejectedOptions.length,
      verifiedReceipts: extracted.verifiedReceipts.length,
      openThreads: extracted.openThreads.length,
    },
  }
}
