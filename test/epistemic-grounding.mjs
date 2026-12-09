import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { AgentMemory } from '@qiuxu/memex-core/engine'

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `memex-${prefix}-`))
}

function sha256(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

test('W2-1: store rejects forged verified_receipt lacking execution/artifact anchor or claiming non-zero exitCode, while tagging hypotheses explicitly', () => {
  const dir = makeTempDir('w2-epistemic-anchor')
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(project, { recursive: true })
  const engine = new AgentMemory({ root, cwd: project, sessionId: 'w2-s1', levels: ['l2', 'l3'] })
  try {
    assert.throws(
      () => engine.write({
        kind: 'fact',
        title: 'Forged passing test claim',
        body: 'All integration tests passed.',
        provenance: { epistemicStatus: 'verified_receipt' },
      }),
      /verified_receipt requires a provenance\.receipt object/,
    )

    assert.throws(
      () => engine.write({
        kind: 'fact',
        title: 'Failing command disguised as verified receipt',
        body: 'Command exited with status 1.',
        provenance: {
          epistemicStatus: 'verified_receipt',
          receipt: { toolName: 'Bash', toolCallId: 'c_fail', exitCode: 1 },
        },
      }),
      /non-zero exitCode/,
    )

    const validReceipt = engine.write({
      kind: 'artifact',
      title: 'SQLite consistency suite result',
      body: '16/16 concurrent writer tests passed.',
      provenance: {
        epistemicStatus: 'verified_receipt',
        receipt: { toolName: 'Bash', toolCallId: 'c_ok_1', exitCode: 0, gitCommit: '11e6a7a' },
      },
    })
    assert.ok(validReceipt.id)

    const hypothesis = engine.write({
      kind: 'open-thread',
      title: 'Candidate WAL checkpoint tuning',
      body: 'Hypothesis: lowering wal_autocheckpoint to 250 pages might reduce tail latency.',
      provenance: { epistemicStatus: 'hypothesis_or_plan' },
    })
    assert.ok(hypothesis.id)

    const mat = engine.materializeContext({ query: 'SQLite WAL consistency', budgetTokens: 1200 })
    assert.match(mat.text, /\[VERIFIED_RECEIPT\] SQLite consistency suite result/)
    assert.match(mat.text, /\[HYPOTHESIS\/PLAN — UNVERIFIED\] Candidate WAL checkpoint tuning/)
    assert.equal(mat.epistemicCounts.verified_receipt, 1)
    assert.equal(mat.epistemicCounts.hypothesis_or_plan, 1)
  } finally {
    engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('W2-2: tight-budget materialization never clips an unresolved conflict into a silent single-sided answer', () => {
  const dir = makeTempDir('w2-conflict-guard')
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(project, { recursive: true })
  const engine = new AgentMemory({ root, cwd: project, sessionId: 'w2-s2', levels: ['l3'] })
  try {
    // Two large (~380 token each) conflicting active specifications on the same source
    const paddingA = 'Detailed deployment protocol clause alpha. '.repeat(32)
    const paddingB = 'Detailed deployment protocol clause beta. '.repeat(32)

    const sideA = engine.write({
      kind: 'decision',
      title: 'Gateway timeout contract (v1)',
      summary: 'Gateway timeout MUST be 1500ms with zero retries.',
      body: `Gateway timeout MUST be 1500ms with zero retries.\n${paddingA}`,
      provenance: {
        epistemicStatus: 'design_decision',
        evidence: { source: 'spec://gateway/timeout', version: 'v1' },
      },
    })

    const sideB = engine.write({
      kind: 'decision',
      title: 'Gateway timeout contract (v2)',
      summary: 'Gateway timeout MUST be 5000ms with 2 exponential retries.',
      body: `Gateway timeout MUST be 5000ms with 2 exponential retries.\n${paddingB}`,
      provenance: {
        epistemicStatus: 'design_decision',
        evidence: { source: 'spec://gateway/timeout', version: 'v2' },
      },
    })

    // Under budgetTokens=520, both full ~380-token bodies CANNOT fit simultaneously (~760 tokens > 520),
    // whereas naive greedy packing would pack 1 side and silently drop the other!
    const mat = engine.materializeContext({
      query: 'Gateway timeout contract retries',
      budgetTokens: 520,
      enforceTotalBudget: true,
    })

    assert.ok(mat.tokens <= 520, `strict budget ceiling must hold (got ${mat.tokens})`)
    assert.equal(mat.budgetStatus, 'ok')
    assert.equal(mat.activeConflicts.length, 1)
    assert.deepEqual(mat.activeConflicts[0].recordIds.sort(), [sideA.id, sideB.id].sort())
    assert.equal(mat.activeConflicts[0].bothFullBodiesIncluded, false)
    assert.ok(
      mat.includedIds.includes('conflict-guard:source:spec://gateway/timeout'),
      'pinned dual-side conflict guard must be materialized inside the tight budget',
    )
    assert.match(mat.text, /\[ACTIVE CONFLICT — DO NOT ASSUME SINGLE SIDE\]/)
    assert.ok(mat.text.includes(sideA.id) && mat.text.includes(sideB.id), 'both conflicting record IDs must appear in window')
    assert.match(mat.text, /1500ms/)
    assert.match(mat.text, /5000ms/)
  } finally {
    engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('W2-3: worktree freshness evaluator flags receipts whose referenced files or HEAD commit drifted', () => {
  const dir = makeTempDir('w2-worktree-freshness')
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(join(project, 'src'), { recursive: true })
  const targetFile = join(project, 'src/router.js')
  const initialCode = 'export const MAX_ROUTES = 32\n'
  writeFileSync(targetFile, initialCode)

  const engine = new AgentMemory({ root, cwd: project, sessionId: 'w2-s3', levels: ['l2', 'l3'] })
  try {
    const fileReceipt = engine.write({
      kind: 'artifact',
      title: 'Router unit test pass',
      body: 'src/router.js passed 14 assertions.',
      provenance: {
        epistemicStatus: 'verified_receipt',
        receipt: {
          toolName: 'node:test',
          exitCode: 0,
          gitCommit: 'aaa1111',
          fileDigests: { 'src/router.js': sha256(initialCode) },
        },
      },
    })

    const commitOnlyReceipt = engine.write({
      kind: 'artifact',
      title: 'Full integration smoke',
      body: 'Integration smoke passed at commit aaa1111.',
      provenance: {
        epistemicStatus: 'verified_receipt',
        receipt: {
          toolName: 'npm-test',
          exitCode: 0,
          gitCommit: 'aaa1111',
        },
      },
    })

    // 1. Before any file edit and at matching HEAD -> both fresh!
    const freshMat = engine.materializeContext({
      query: 'Router unit test integration smoke',
      budgetTokens: 1200,
      worktree: { cwd: project, headCommit: 'aaa1111999' },
    })
    assert.equal(freshMat.staleReceipts.length, 0)
    assert.match(freshMat.text, /\[VERIFIED_RECEIPT\] Router unit test pass/)

    // 2. Advance HEAD without touching src/router.js -> commit-only receipt needs reverification, file-digest receipt stays fresh!
    const headDriftMat = engine.materializeContext({
      query: 'Router unit test integration smoke',
      budgetTokens: 1200,
      worktree: { cwd: project, headCommit: 'bbb2222888' },
    })
    assert.equal(headDriftMat.staleReceipts.length, 1)
    assert.equal(headDriftMat.staleReceipts[0].id, commitOnlyReceipt.id)
    assert.equal(headDriftMat.staleReceipts[0].state, 'needs_reverification_at_head')
    assert.match(headDriftMat.text, /\[NEEDS_REVERIFY: recorded at aaa1111, HEAD moved\] Full integration smoke/)
    assert.match(headDriftMat.text, /\[VERIFIED_RECEIPT\] Router unit test pass/)

    // 3. Modify src/router.js in worktree -> fileReceipt immediately flagged stale_against_worktree!
    writeFileSync(targetFile, 'export const MAX_ROUTES = 128 // edited after receipt\n')
    const fileDriftMat = engine.materializeContext({
      query: 'Router unit test integration smoke',
      budgetTokens: 1200,
      worktree: { cwd: project, headCommit: 'bbb2222888' },
    })
    const staleFileEntry = fileDriftMat.staleReceipts.find((s) => s.id === fileReceipt.id)
    assert.ok(staleFileEntry, 'modified worktree file must mark receipt stale')
    assert.equal(staleFileEntry.state, 'stale_against_worktree')
    assert.equal(staleFileEntry.changedFiles[0].path, 'src/router.js')
    assert.equal(staleFileEntry.changedFiles[0].reason, 'content_modified')
    assert.match(fileDriftMat.text, /\[STALE_RECEIPT: worktree file changed — re-run before relying\] Router unit test pass/)
  } finally {
    engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
