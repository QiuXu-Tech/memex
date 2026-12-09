/**
 * Epistemic status contract, execution-receipt anchoring, worktree freshness
 * checks, and dual-side conflict detection for window materialization (W2).
 *
 * Prevents models in long-horizon builds from mistaking unverified hypotheses,
 * stale pre-edit receipts, or single-sided conflicting fragments for confirmed
 * facts (`docs/context-goals.zh-CN.md` §3).
 *
 * @module @qiuxu/memex-core/epistemic-contract
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

export const EPISTEMIC_STATUSES = Object.freeze([
  'verified_receipt',
  'user_constraint',
  'design_decision',
  'hypothesis_or_plan',
  'observation',
])

export const CONSTRAINT_KINDS = Object.freeze([
  'requirement',
  'rejected_option',
  'boundary',
])

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/**
 * Resolve the current Git HEAD commit SHA for `cwd` using pure filesystem reads
 * (zero `git` subprocess spawn; supports standard `.git/` directories, worktree
 * `.git` gitdir files, loose refs, and `packed-refs`). Returns `null` if `cwd`
 * is not inside a Git repository.
 */
export function resolveGitHeadCommitSync(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null
  let cur = resolve(cwd)
  for (let depth = 0; depth < 16; depth += 1) {
    const dotGit = resolve(cur, '.git')
    if (existsSync(dotGit)) {
      try {
        let gitDir = dotGit
        const st = statSync(dotGit)
        if (st.isFile()) {
          const ptr = readFileSync(dotGit, 'utf8').trim()
          const m = ptr.match(/^gitdir:\s*(.+)$/i)
          if (!m) return null
          gitDir = resolve(cur, m[1].trim())
        }
        const headRaw = readFileSync(resolve(gitDir, 'HEAD'), 'utf8').trim()
        if (/^[0-9a-f]{40}$/i.test(headRaw)) return headRaw.toLowerCase()
        const refMatch = headRaw.match(/^ref:\s*(.+)$/i)
        if (!refMatch) return null
        const refName = refMatch[1].trim()
        // Check gitDir and optional commondir (for linked git worktrees)
        const candidateDirs = [gitDir]
        const commonDirPath = resolve(gitDir, 'commondir')
        if (existsSync(commonDirPath)) {
          candidateDirs.push(resolve(gitDir, readFileSync(commonDirPath, 'utf8').trim()))
        }
        for (const baseDir of candidateDirs) {
          const looseRef = resolve(baseDir, refName)
          if (existsSync(looseRef) && statSync(looseRef).isFile()) {
            const sha = readFileSync(looseRef, 'utf8').trim()
            if (/^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase()
          }
          const packed = resolve(baseDir, 'packed-refs')
          if (existsSync(packed) && statSync(packed).isFile()) {
            for (const line of readFileSync(packed, 'utf8').split('\n')) {
              if (!line || line.startsWith('#') || line.startsWith('^')) continue
              const [sha, name] = line.trim().split(/\s+/)
              if (name === refName && /^[0-9a-f]{40}$/i.test(sha)) return sha.toLowerCase()
            }
          }
        }
        return null
      } catch {
        return null
      }
    }
    const parent = resolve(cur, '..')
    if (parent === cur) break
    cur = parent
  }
  return null
}

/**
 * Validate and normalize `provenance.epistemicStatus` and `provenance.receipt`
 * when writing a record. Rejects forged `verified_receipt` claims that lack a
 * concrete execution or artifact anchor.
 */
export function normalizeEpistemicProvenance(provenance = {}) {
  if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) return provenance
  const status = provenance.epistemicStatus
  if (status === undefined) return provenance
  if (!EPISTEMIC_STATUSES.includes(status)) {
    throw new TypeError(`memory: epistemicStatus must be one of ${EPISTEMIC_STATUSES.join(', ')}`)
  }
  const next = { ...provenance, epistemicStatus: status }
  if (next.constraintKind !== undefined && !CONSTRAINT_KINDS.includes(next.constraintKind)) {
    throw new TypeError(`memory: constraintKind must be one of ${CONSTRAINT_KINDS.join(', ')}`)
  }
  if (status === 'verified_receipt') {
    const r = next.receipt
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      throw new TypeError('memory: verified_receipt requires a provenance.receipt object')
    }
    const hasExit = Number.isSafeInteger(r.exitCode)
    const hasToolId = typeof r.toolCallId === 'string' && r.toolCallId.trim().length > 0
    const hasCommit = typeof r.gitCommit === 'string' && /^[0-9a-f]{7,40}$/i.test(r.gitCommit.trim())
    const hasDigests = r.fileDigests !== null && typeof r.fileDigests === 'object' && !Array.isArray(r.fileDigests) && Object.keys(r.fileDigests).length > 0
    if (!hasExit && !hasToolId && !hasCommit && !hasDigests) {
      throw new TypeError('memory: verified_receipt requires exitCode, toolCallId, gitCommit, or fileDigests in provenance.receipt')
    }
    if (hasExit && r.exitCode !== 0 && r.allowNonZeroExit !== true) {
      throw new TypeError(`memory: verified_receipt cannot claim passing verification with non-zero exitCode (${r.exitCode}) unless allowNonZeroExit=true`)
    }
  }
  return next
}

/**
 * Resolve effective epistemic classification for display and pager ranking,
 * handling both explicitly tagged v0.68 records and legacy untagged records.
 */
export function classifyRecordEpistemic(record) {
  const prov = record?.provenance ?? {}
  if (EPISTEMIC_STATUSES.includes(prov.epistemicStatus)) {
    return {
      status: prov.epistemicStatus,
      constraintKind: prov.constraintKind ?? null,
      explicit: true,
    }
  }
  const text = `${record?.title ?? ''}\n${record?.summary ?? ''}\n${record?.body ?? ''}`
  if (record?.kind === 'open-thread' || /\b(?:hypothesis|unverified|tentative|todo|proposed plan)\b|(?:未验证|推测|待验证|暂定方案)/iu.test(text)) {
    return { status: 'hypothesis_or_plan', constraintKind: null, explicit: false }
  }
  if (prov.receipt && typeof prov.receipt === 'object' && prov.receipt.exitCode === 0) {
    return { status: 'verified_receipt', constraintKind: null, explicit: false }
  }
  if (record?.kind === 'decision') {
    return { status: 'design_decision', constraintKind: null, explicit: false }
  }
  return { status: 'observation', constraintKind: null, explicit: false }
}

/**
 * Check whether a record's execution receipt is still fresh relative to the
 * current worktree (`cwd` file digests and/or `headCommit`).
 */
export function evaluateWorktreeFreshness(record, worktree = {}) {
  const receipt = record?.provenance?.receipt
  if (!receipt || typeof receipt !== 'object') {
    return { state: 'not_applicable', reason: null, changedFiles: [] }
  }
  const cwd = typeof worktree.cwd === 'string' && worktree.cwd.trim() ? resolve(worktree.cwd) : null
  const changedFiles = []
  let checkedAnyDigest = false

  if (cwd && receipt.fileDigests && typeof receipt.fileDigests === 'object' && !Array.isArray(receipt.fileDigests)) {
    for (const [relPath, expectedSha] of Object.entries(receipt.fileDigests)) {
      if (typeof relPath !== 'string' || !relPath.trim() || typeof expectedSha !== 'string') continue
      if (isAbsolute(relPath)) {
        changedFiles.push({ path: relPath, reason: 'unsafe_absolute_path' })
        continue
      }
      const target = resolve(cwd, relPath)
      const relCheck = relative(cwd, target)
      if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
        changedFiles.push({ path: relPath, reason: 'outside_worktree' })
        continue
      }
      checkedAnyDigest = true
      const cache = worktree.digestCache instanceof Map ? worktree.digestCache : null
      let entry = cache ? cache.get(target) : undefined
      if (entry === undefined) {
        if (!existsSync(target) || !statSync(target).isFile()) {
          entry = { missing: true, actualSha: null }
        } else {
          entry = { missing: false, actualSha: sha256Buffer(readFileSync(target)) }
        }
        if (cache) cache.set(target, entry)
      }
      if (entry.missing) {
        changedFiles.push({ path: relPath, reason: 'missing' })
        continue
      }
      if (entry.actualSha !== expectedSha.toLowerCase()) {
        changedFiles.push({ path: relPath, reason: 'content_modified', expectedSha, actualSha: entry.actualSha })
      }
    }
    if (changedFiles.length > 0) {
      return {
        state: 'stale_against_worktree',
        reason: 'referenced_file_modified_or_missing',
        changedFiles,
      }
    }
  }

  const resolvedHead = (typeof worktree.headCommit === 'string' && worktree.headCommit.trim())
    ? worktree.headCommit.trim()
    : (worktree.autoDetectGitHead !== false && cwd ? resolveGitHeadCommitSync(cwd) : null)
  const headCommit = resolvedHead ? resolvedHead.toLowerCase() : null
  const recCommit = typeof receipt.gitCommit === 'string' && receipt.gitCommit.trim()
    ? receipt.gitCommit.trim().toLowerCase()
    : null

  if (headCommit && recCommit && !headCommit.startsWith(recCommit) && !recCommit.startsWith(headCommit)) {
    // If every referenced file digest was explicitly checked and still matches byte-for-byte,
    // the file-level receipt still holds even though unrelated commits advanced HEAD.
    if (!checkedAnyDigest) {
      return {
        state: 'needs_reverification_at_head',
        reason: 'head_commit_advanced',
        recordedCommit: receipt.gitCommit,
        currentHead: resolvedHead,
        changedFiles: [],
      }
    }
  }

  return { state: 'fresh', reason: null, changedFiles: [] }
}

/**
 * Format an explicit epistemic badge for materialized page titles/headers when
 * a record carries explicit v0.68 epistemic metadata or worktree staleness.
 */
export function formatEpistemicBadge(epistemic, freshness) {
  const parts = []
  if (epistemic.status === 'verified_receipt') {
    if (freshness?.state === 'stale_against_worktree') {
      parts.push('STALE_RECEIPT: worktree file changed — re-run before relying')
    } else if (freshness?.state === 'needs_reverification_at_head') {
      parts.push(`NEEDS_REVERIFY: recorded at ${freshness.recordedCommit}, HEAD moved`)
    } else {
      parts.push('VERIFIED_RECEIPT')
    }
  } else if (epistemic.status === 'user_constraint') {
    parts.push(epistemic.constraintKind === 'rejected_option' ? 'REJECTED_OPTION — DO NOT RETRY' : 'USER_CONSTRAINT')
  } else if (epistemic.status === 'design_decision') {
    parts.push('DESIGN_DECISION')
  } else if (epistemic.status === 'hypothesis_or_plan') {
    parts.push('HYPOTHESIS/PLAN — UNVERIFIED')
  }
  return parts.length > 0 ? `[${parts.join(' | ')}]` : ''
}

/**
 * Identify unresolved active conflicts across candidate rows before budget
 * packing so `context-pager` never silently clips one side of a conflict.
 *
 * Groups records by `provenance.coordination.topicKey` (L3 module/contract key)
 * or `provenance.evidence.source` (evidence source URI). Two active records in
 * the same group conflict when neither `links.supersedes` the other and their
 * normalized bodies differ (and, for evidence sources, versions differ or
 * `conflictUnresolved` is flagged).
 */
export function findMaterializationConflicts(rows, getRecordBody) {
  const supersededIds = new Set()
  for (const row of rows) {
    const sup = row?.links?.supersedes
    if (Array.isArray(sup)) for (const id of sup) supersededIds.add(String(id))
    else if (typeof sup === 'string' && sup) supersededIds.add(sup)
  }

  const groups = new Map()
  const singleFlagged = []

  for (const row of rows) {
    if (!row || row.status === 'superseded' || supersededIds.has(row.id)) continue
    const body = String(getRecordBody(row) ?? row.summary ?? '').trim()
    if (row.provenance?.conflictUnresolved === true) {
      singleFlagged.push({
        groupKey: row.provenance?.coordination?.topicKey ?? row.provenance?.evidence?.source ?? `record:${row.id}`,
        records: [{ row, body }],
        reason: 'explicit_conflict_unresolved',
      })
    }
    const coordTopic = row.provenance?.coordination?.topicKey
    const evSource = row.provenance?.evidence?.source
    const key = typeof coordTopic === 'string' && coordTopic.trim()
      ? `topic:${coordTopic.trim()}`
      : (typeof evSource === 'string' && evSource.trim() ? `source:${evSource.trim()}` : null)
    if (!key) continue
    const list = groups.get(key) ?? []
    list.push({ row, body, version: row.provenance?.evidence?.version ?? row.provenance?.coordination?.contractVersion ?? null })
    groups.set(key, list)
  }

  const conflicts = [...singleFlagged]
  for (const [groupKey, entries] of groups.entries()) {
    if (entries.length < 2) continue
    const distinctBodies = new Set(entries.map((e) => e.body))
    if (distinctBodies.size < 2) continue
    const isTopicGroup = groupKey.startsWith('topic:')
    const distinctVersions = new Set(entries.map((e) => e.version).filter(Boolean))
    if (isTopicGroup || distinctVersions.size >= 2 || entries.some((e) => e.row.provenance?.conflictFlagged === true)) {
      conflicts.push({
        groupKey,
        records: entries,
        reason: isTopicGroup ? 'concurrent_project_topic_divergence' : 'conflicting_active_source_versions',
      })
    }
  }
  return conflicts
}
