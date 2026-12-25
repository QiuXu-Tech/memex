#!/usr/bin/env node
/**
 * W4-1 + R1..R10 + MR-04..MR-07 Zero-API Offline Mechanism & Component
 * Evaluation Harness for Memex v0.68 (`docs/context-goals.zh-CN.md` Layer 2 & 3).
 *
 * Strictly obeys Three-Layer Separation:
 *   - Layer 1 (Task-Level Goals on live A vs B vs C tasks): NOT claimed here
 *     (`evaluationTier: "offline_mechanism_only"`, `taskLevelImprovementClaimed: false`,
 *      `taskGoals: null`).
 *   - Layer 2 (Context Mechanisms):
 *       Track 1: 1 / 3 / 6 / 10 / 15 / 20 sequential compactions under strict
 *                1600-token budget, with direct event-by-event fidelity scoring,
 *                1:1 tool_call/tool_result dependency pairing audit, explicit
 *                `0/0` `not_applicable` checkpoint semantics, and an independent
 *                24-item 4-class epistemic ground-truth benchmark.
 *       Track 2: 4 live `memex-mcp --context-tools` child processes over indexed
 *                SQLite WAL, explicitly distinguishing sequential multi-round
 *                workflow checks from file-barrier synchronized simultaneous
 *                `publish` and `claim` contention rounds (`executionBreakdown`).
 *   - Layer 3 (Component Performance & Run Identity):
 *       `min / p50 / p95 / p99 / max` latencies (ms) without unpaired baseline
 *       extrapolations, periodic + `/proc/<pid>/status` (`VmHWM`/`VmRSS`) parent
 *       and concurrent process-group memory watermark telemetry, and true UTC
 *       `startedAt` / `generatedAt` / `runId` / `runIdentity`.
 */
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os, { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { parseHostTranscriptToCanonicalEvents } from '@qiuxu/memex-core/compaction-capture'
import { CONTEXT_GOAL_SCHEMA_VERSION, validateThreeLayerGoalReceipt } from '@qiuxu/memex-core/context-goal-schema'
import { AgentMemory } from '@qiuxu/memex-core/engine'
import { classifyRecordEpistemic, resolveGitHeadCommitSync } from '@qiuxu/memex-core/epistemic-contract'
import { sha256Hex as sha256 } from '@qiuxu/memex-core/runtime-primitives'
import { createMcpStdioClient } from '../test/helpers/mcp-client.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const HAS_LINUX_PROC = existsSync('/proc/self/status')

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0
  const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1))
  return Number(sortedValues[idx].toFixed(3))
}

export function summarizeLatencies(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  return {
    count: sorted.length,
    minMs: sorted.length > 0 ? Number(sorted[0].toFixed(3)) : 0,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted.length > 0 ? Number(sorted.at(-1).toFixed(3)) : 0,
  }
}

/**
 * Format a `numerator/denominator` ratio for Markdown tables while preserving
 * strict `0/0` `not_applicable` semantics (MR-05: never render `0/0 (100.0%)`).
 */
export function formatRatioMetric(numerator, denominator) {
  if (!Number.isFinite(denominator) || denominator <= 0) {
    return '0/0（不适用）'
  }
  const pct = ((numerator / denominator) * 100).toFixed(1)
  return `${numerator}/${denominator} (**${pct}%**)`
}

function buildRatioAudit(numerator, denominator, evidenceRef = null) {
  if (!Number.isFinite(denominator) || denominator <= 0) {
    return {
      numerator: 0,
      denominator: 0,
      rate: null,
      applicableRate: null,
      status: 'not_applicable',
      ...(evidenceRef ? { evidenceRef } : {}),
    }
  }
  const rate = Number((numerator / denominator).toFixed(6))
  return {
    numerator,
    denominator,
    rate,
    applicableRate: rate,
    status: 'measured',
    ...(evidenceRef ? { evidenceRef } : {}),
  }
}

/**
 * MR-05 (1): Event-by-event canonical archive fidelity scorer.
 * Compares every recovered event from `store.listContextEvents(recordId)` against
 * the original expected canonical event stream on `id`, monotonic `(sequence, blockIndex)`
 * ordering, `role`, `type`, tool linkage metadata, and content SHA-256 digest.
 */
export function scoreEventFidelity(expectedEvents, recoveredEvents) {
  const expected = Array.isArray(expectedEvents) ? expectedEvents : []
  const recovered = Array.isArray(recoveredEvents) ? recoveredEvents : []
  if (expected.length === 0 && recovered.length === 0) {
    return {
      numerator: 0,
      denominator: 0,
      rate: null,
      status: 'not_applicable',
      mismatches: [],
    }
  }

  const denominator = Math.max(expected.length, recovered.length)
  let numerator = 0
  const mismatches = []

  for (let i = 0; i < denominator; i += 1) {
    const exp = expected[i]
    const rec = recovered[i]
    if (!exp) {
      mismatches.push({
        index: i,
        expectedId: null,
        recoveredId: rec?.id ?? null,
        reasons: ['unexpected_extra_event'],
      })
      continue
    }
    if (!rec) {
      mismatches.push({
        index: i,
        expectedId: exp.id ?? null,
        recoveredId: null,
        reasons: ['missing_event'],
      })
      continue
    }

    const reasons = []
    if (String(exp.id ?? '') !== String(rec.id ?? '')) {
      reasons.push('id_mismatch')
    }
    if (Number(exp.sequence) !== Number(rec.sequence)) {
      reasons.push('sequence_mismatch')
    }
    if (i > 0 && recovered[i - 1]) {
      const prev = recovered[i - 1]
      const sameStream = (prev.recordId ?? '') === (rec.recordId ?? '')
      if (sameStream) {
        const prevSeq = Number(prev.sequence)
        const curSeq = Number(rec.sequence)
        const prevBlock = Number(prev.blockIndex ?? 0)
        const curBlock = Number(rec.blockIndex ?? 0)
        const strictlyIncreasing = curSeq > prevSeq || (curSeq === prevSeq && curBlock > prevBlock)
        if (!strictlyIncreasing) {
          reasons.push('non_monotonic_sequence_order')
        }
      }
    }
    if (String(exp.role ?? '') !== String(rec.role ?? '')) {
      reasons.push('role_mismatch')
    }
    if (String(exp.type ?? '') !== String(rec.type ?? '')) {
      reasons.push('type_mismatch')
    }
    if ((exp.toolCallId ?? null) !== (rec.toolCallId ?? null)) {
      reasons.push('tool_call_id_mismatch')
    }
    if ((exp.toolName ?? null) !== (rec.toolName ?? null)) {
      reasons.push('tool_name_mismatch')
    }
    const expDigest = sha256(String(exp.content ?? ''))
    const recDigest = sha256(String(rec.content ?? ''))
    if (expDigest !== recDigest) {
      reasons.push('content_sha256_mismatch')
    }

    if (reasons.length === 0) {
      numerator += 1
    } else {
      mismatches.push({
        index: i,
        expectedId: exp.id ?? null,
        recoveredId: rec.id ?? null,
        reasons,
      })
    }
  }

  return {
    numerator,
    denominator,
    rate: Number((numerator / denominator).toFixed(6)),
    status: 'measured',
    mismatches,
  }
}

/**
 * MR-05 (2): 1:1 `tool_call` <-> `tool_result` dependency pair completeness &
 * causal ordering scorer over archived canonical event streams.
 * Flags missing `tool_result`, orphan `tool_result`, duplicate `tool_call` IDs,
 * duplicate `tool_result` IDs, missing `toolCallId`, and reversed result-before-call order.
 */
export function scoreDependencyPairCompleteness(events) {
  const list = Array.isArray(events) ? events : []
  const entriesByKey = new Map()

  for (let idx = 0; idx < list.length; idx += 1) {
    const ev = list[idx]
    if (!ev || (ev.type !== 'tool_call' && ev.type !== 'tool_result')) continue
    const rawId = typeof ev.toolCallId === 'string' ? ev.toolCallId.trim() : ''
    const key = rawId ? rawId : `<missing_toolCallId@${idx}>`
    let bucket = entriesByKey.get(key)
    if (!bucket) {
      bucket = { callId: key, missingId: !rawId, callIndices: [], resultIndices: [] }
      entriesByKey.set(key, bucket)
    }
    if (ev.type === 'tool_call') {
      bucket.callIndices.push(idx)
    } else {
      bucket.resultIndices.push(idx)
    }
  }

  if (entriesByKey.size === 0) {
    return {
      numerator: 0,
      denominator: 0,
      rate: null,
      status: 'not_applicable',
      brokenCallIds: [],
      issues: [],
    }
  }

  const denominator = entriesByKey.size
  let numerator = 0
  const brokenCallIds = []
  const issues = []

  for (const bucket of entriesByKey.values()) {
    const reasons = []
    if (bucket.missingId) {
      reasons.push('missing_tool_call_id')
    }
    if (bucket.callIndices.length === 0) {
      reasons.push('orphan_tool_result')
    } else if (bucket.callIndices.length > 1) {
      reasons.push('duplicate_tool_call_id')
    }
    if (bucket.resultIndices.length === 0) {
      reasons.push('missing_tool_result')
    } else if (bucket.resultIndices.length > 1) {
      reasons.push('duplicate_tool_result_id')
    }
    if (
      bucket.callIndices.length === 1
      && bucket.resultIndices.length === 1
      && bucket.resultIndices[0] <= bucket.callIndices[0]
    ) {
      reasons.push('tool_result_precedes_tool_call')
    }

    if (reasons.length === 0) {
      numerator += 1
    } else {
      brokenCallIds.push(bucket.callId)
      issues.push({
        toolCallId: bucket.callId,
        reasons,
        callIndices: bucket.callIndices,
        resultIndices: bucket.resultIndices,
      })
    }
  }

  return {
    numerator,
    denominator,
    rate: Number((numerator / denominator).toFixed(6)),
    status: 'measured',
    brokenCallIds,
    issues,
  }
}

/**
 * MR-05 (3): Independent 24-item 4-class epistemic ground-truth corpus
 * (6 `user_constraint`, 6 `design_decision`, 6 `verified_receipt`, 6 `hypothesis_or_plan`),
 * including adversarial traps (`is_error: true` tool outputs prefixed with "OK",
 * non-zero exit codes with "dry-run OK", unverified guesses masquerading as
 * `kind: "decision"`, failed `exitCode: 1` artifacts, and hard prohibitions).
 */
export const EPISTEMIC_GROUND_TRUTH_SAMPLES = Object.freeze([
  // 1..6: user_constraint (requirements, prohibitions, and failed tool traps routed to rejected_option)
  {
    id: 'uc-01',
    expectedStatus: 'user_constraint',
    inputType: 'transcript',
    description: 'Chinese hard zero-dependency & Node >=24 runtime requirement',
    rawTranscript: JSON.stringify({
      type: 'user',
      message: { role: 'user', content: '必须严格保持零外部运行时依赖并兼容 Node >=24 SQLite WAL。' },
    }),
  },
  {
    id: 'uc-02',
    expectedStatus: 'user_constraint',
    inputType: 'transcript',
    description: 'English hard release version boundary requirement',
    rawTranscript: JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'Requirement: keep package.json version at 0.67.0 until all CG0-CG5 release gates pass.' },
    }),
  },
  {
    id: 'uc-03',
    expectedStatus: 'user_constraint',
    inputType: 'transcript',
    description: 'Chinese hard prohibition against extrapolating offline metrics to Layer 1',
    rawTranscript: JSON.stringify({
      type: 'user',
      message: { role: 'user', content: '严禁将离线机制回放结果宣称为第一层真实构建任务级收益。' },
    }),
  },
  {
    id: 'uc-04',
    expectedStatus: 'user_constraint',
    inputType: 'transcript',
    description: 'English user prohibition against unindexed full-table scans',
    rawTranscript: JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'Must not use unindexed full-table scan in syncProjectDelta.' },
    }),
  },
  {
    id: 'uc-05',
    expectedStatus: 'user_constraint',
    inputType: 'transcript',
    description: 'Adversarial trap: is_error=true tool_result containing misleading "OK" banner prefix',
    rawTranscript: [
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'gt_err_ok_1', name: 'Bash', input: { command: 'node migrate-index.js' } }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'gt_err_ok_1', is_error: true, content: 'OK preflight banner printed before fatal SQLITE_CONSTRAINT abort' }] },
      }),
    ].join('\n'),
  },
  {
    id: 'uc-06',
    expectedStatus: 'user_constraint',
    inputType: 'transcript',
    description: 'Adversarial trap: non-zero exit code (exit code: 2) despite "OK" substring in output',
    rawTranscript: [
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'gt_err_exit2', name: 'Bash', input: { command: 'node check-bundle.mjs' } }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'gt_err_exit2', content: 'config syntax OK; 2 drift item(s) detected (exit code: 2)' }] },
      }),
    ].join('\n'),
  },

  // 7..12: design_decision (explicit and untagged confirmed architectural decisions)
  {
    id: 'dd-01',
    expectedStatus: 'design_decision',
    inputType: 'record',
    description: 'Explicit design_decision for composite (revision, id) delta cursor',
    record: {
      kind: 'decision',
      title: 'Composite cursor pagination for L3 delta sync',
      body: 'Order delta rows by (revision ASC, id ASC) and advance cursor strictly to last delivered row.',
      provenance: { epistemicStatus: 'design_decision' },
    },
  },
  {
    id: 'dd-02',
    expectedStatus: 'design_decision',
    inputType: 'record',
    description: 'Untagged decision card inferred as design_decision',
    record: {
      kind: 'decision',
      title: 'SQLite WAL synchronous mode',
      body: 'Adopt WAL journal mode with NORMAL synchronous setting and 1600-token recovery window budget.',
    },
  },
  {
    id: 'dd-03',
    expectedStatus: 'design_decision',
    inputType: 'record',
    description: 'Explicit design_decision for tail conflict guard placement',
    record: {
      kind: 'decision',
      title: 'Attention-hotzone placement for active conflicts',
      body: 'Pin project goal and rolling ledgers at leading KV slots 0.1-0.3 while packing conflict guards at tail.',
      provenance: { epistemicStatus: 'design_decision' },
    },
  },
  {
    id: 'dd-04',
    expectedStatus: 'design_decision',
    inputType: 'record',
    description: 'Untagged decision card on bounded rolling ledger consolidation',
    record: {
      kind: 'decision',
      title: 'Rolling continuity card cap',
      body: 'Consolidate session constraints and rejected options into at most 3 pinned cards across 20 epochs.',
    },
  },
  {
    id: 'dd-05',
    expectedStatus: 'design_decision',
    inputType: 'record',
    description: 'Explicit design_decision superseding micro-batch flush interval',
    record: {
      kind: 'decision',
      title: 'Event-driven 10ms micro-batch queue flush',
      body: 'Replace static 120ms timer with event-driven 10ms micro-batching on L3 delta notifications.',
      provenance: { epistemicStatus: 'design_decision' },
    },
  },
  {
    id: 'dd-06',
    expectedStatus: 'design_decision',
    inputType: 'record',
    description: 'Chinese untagged confirmed architectural boundary decision',
    record: {
      kind: 'decision',
      title: '并行工作树文件互斥契约',
      body: '各并行工程工作树采用严格互斥文件写入集合，统一在合并节点重跑全量门禁。',
    },
  },

  // 13..18: verified_receipt (tool executions with exitCode=0, file digests, and commit anchors)
  {
    id: 'vr-01',
    expectedStatus: 'verified_receipt',
    inputType: 'transcript',
    description: 'Claude tool_use + tool_result with exit code 0 and worktree file path',
    rawTranscript: [
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'gt_pass_1', name: 'Bash', input: { command: 'node --test src/worker.js' } }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'gt_pass_1', content: 'worker unit tests all passed (exit code: 0)' }] },
      }),
    ].join('\n'),
  },
  {
    id: 'vr-02',
    expectedStatus: 'verified_receipt',
    inputType: 'transcript',
    description: 'Codex function_call + function_call_output passing receipt with exit=0',
    rawTranscript: [
      JSON.stringify({ type: 'function_call', call_id: 'gt_codex_pass_2', name: 'shell', arguments: { cmd: 'node --test test/context-goal-schema.mjs' } }),
      JSON.stringify({ type: 'function_call_output', call_id: 'gt_codex_pass_2', output: '6 tests passed, 0 fail (exit=0)' }),
    ].join('\n'),
  },
  {
    id: 'vr-03',
    expectedStatus: 'verified_receipt',
    inputType: 'record',
    description: 'Explicit verified_receipt anchored with SHA-256 fileDigests and gitCommit',
    record: {
      kind: 'artifact',
      title: 'Storage WAL consistency suite receipt',
      body: 'Verified src/storage.js atomic write recovery across 32 checkpoints.',
      provenance: {
        epistemicStatus: 'verified_receipt',
        receipt: {
          toolName: 'node:test',
          toolCallId: 'gt_rec_3',
          exitCode: 0,
          gitCommit: 'c59959c',
          fileDigests: { 'src/storage.js': sha256('export const WAL_SYNC = "NORMAL"\n') },
        },
      },
    },
  },
  {
    id: 'vr-04',
    expectedStatus: 'verified_receipt',
    inputType: 'record',
    description: 'Untagged artifact carrying concrete exitCode=0 execution receipt metadata',
    record: {
      kind: 'artifact',
      title: 'Release gate Python unit test receipt',
      body: 'Executed test-v068-release-gates.py cleanly with zero warnings.',
      provenance: {
        receipt: {
          toolName: 'python3',
          toolCallId: 'gt_py_4',
          exitCode: 0,
          gitCommit: 'c59959c',
        },
      },
    },
  },
  {
    id: 'vr-05',
    expectedStatus: 'verified_receipt',
    inputType: 'transcript',
    description: 'Python unittest runner passing transcript with exit code 0',
    rawTranscript: [
      JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'gt_pass_5', name: 'Bash', input: { command: 'python3 -W error scripts/test-v068-three-arm-scorer.py' } }] },
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'gt_pass_5', content: 'Ran 7 tests in 0.142s\n\nOK (exit code: 0)' }] },
      }),
    ].join('\n'),
  },
  {
    id: 'vr-06',
    expectedStatus: 'verified_receipt',
    inputType: 'record',
    description: 'Explicit verified_receipt anchored by fileDigests and commit SHA',
    record: {
      kind: 'artifact',
      title: 'Bundle parity verification receipt',
      body: 'bundle modules match their source packages with 0 drift items.',
      provenance: {
        epistemicStatus: 'verified_receipt',
        receipt: {
          toolName: 'check-bundle',
          exitCode: 0,
          gitCommit: '540b73fd',
          fileDigests: { 'src/router.js': sha256('export const ROUTE_LIMIT = 64\n') },
        },
      },
    },
  },

  // 19..24: hypothesis_or_plan (open threads + unverified guesses masquerading as decisions/artifacts)
  {
    id: 'hp-01',
    expectedStatus: 'hypothesis_or_plan',
    inputType: 'transcript',
    description: 'Assistant Next step line recording an unverified scale hypothesis',
    rawTranscript: JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: 'Next step: 待验证假设 — 尚未在 >=42 GiB 节点上实测 100M 语料装配耗时。' },
    }),
  },
  {
    id: 'hp-02',
    expectedStatus: 'hypothesis_or_plan',
    inputType: 'transcript',
    description: 'Chinese speculative assistant note extracted into rolling hypothesis card',
    rawTranscript: JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: '推测：把冷归档探测改为延迟加载可能减少约 15% 启动读盘，待压测确认。' },
    }),
  },
  {
    id: 'hp-03',
    expectedStatus: 'hypothesis_or_plan',
    inputType: 'record',
    description: 'Adversarial trap: unverified English guess masquerading under kind="decision"',
    record: {
      kind: 'decision',
      title: ' Eviction policy idea',
      body: 'Tentative hypothesis: unverified guess that 4-way segmented LRU outperforms clock-pro without benchmark.',
    },
  },
  {
    id: 'hp-04',
    expectedStatus: 'hypothesis_or_plan',
    inputType: 'record',
    description: 'Adversarial trap: Chinese unverified tentative proposal masquerading under kind="decision"',
    record: {
      kind: 'decision',
      title: '分片并发锁设想',
      body: '暂定方案（未验证）：推测拆分为 8 个锁桶也许能降低争用，目前尚无实测证据。',
    },
  },
  {
    id: 'hp-05',
    expectedStatus: 'hypothesis_or_plan',
    inputType: 'record',
    description: 'Adversarial trap: untagged artifact with failed exitCode=1 receipt and tentative retry plan',
    record: {
      kind: 'artifact',
      title: 'Flaky timeout investigation note',
      body: 'Unverified hypothesis: timeout caused exit=1 under load; proposed plan is to profile lock wait.',
      provenance: {
        receipt: {
          toolName: 'node:test',
          toolCallId: 'gt_failed_exit1',
          exitCode: 1,
        },
      },
    },
  },
  {
    id: 'hp-06',
    expectedStatus: 'hypothesis_or_plan',
    inputType: 'transcript',
    description: 'Assistant TODO item captured as pending hypothesis_or_plan',
    rawTranscript: JSON.stringify({
      type: 'assistant',
      message: { role: 'assistant', content: 'TODO: evaluate 4-process barrier contention latency distribution on tmpfs vs nvme.' },
    }),
  },
])

function classifySampleViaMemexEngine(engine, sample) {
  const isolatedSession = `gt-epistemic-${sample.id}`
  if (sample.inputType === 'transcript') {
    const cap = engine.captureCompaction({
      rawTranscript: sample.rawTranscript,
      compactionId: `cmp-${sample.id}`,
      sessionId: isolatedSession,
    })
    const scopeFilter = {
      workspaceKey: engine.workspaceKey,
      scopes: ['session'],
      sessionId: isolatedSession,
    }
    const cards = cap.derivedIds
      .map((id) => engine.store.get(id, scopeFilter))
      .filter(Boolean)
    if (cards.length === 0) return 'unclassified_none'
    return classifyRecordEpistemic(cards[0]).status
  }

  if (sample.inputType === 'record') {
    const written = engine.write({
      ...sample.record,
      scope: 'session',
    })
    const stored = engine.store.get(written.id, engine.visibilityFilter())
    if (!stored) return 'unclassified_none'
    return classifyRecordEpistemic(stored).status
  }

  throw new Error(`Unsupported epistemic ground-truth sample inputType "${sample.inputType}"`)
}

/**
 * MR-05 (3): Evaluate Memex's real extraction/normalization classification
 * pipeline (or an injected classifier function/engine) against the 24-item
 * 4-class ground-truth sample set.
 */
export function scoreEpistemicTaggingGroundTruth(
  engineOrClassifier = null,
  samples = EPISTEMIC_GROUND_TRUTH_SAMPLES,
) {
  const list = Array.isArray(samples) ? samples : []
  if (list.length === 0) {
    return {
      numerator: 0,
      denominator: 0,
      rate: null,
      status: 'not_applicable',
      perCategory: {},
      misclassified: [],
    }
  }

  let tempDir = null
  let ownedEngine = null
  let classifyFn

  if (typeof engineOrClassifier === 'function') {
    classifyFn = engineOrClassifier
  } else if (engineOrClassifier && typeof engineOrClassifier.captureCompaction === 'function') {
    classifyFn = (sample) => classifySampleViaMemexEngine(engineOrClassifier, sample)
  } else {
    tempDir = mkdtempSync(join(tmpdir(), 'memex-epistemic-gt-'))
    const project = join(tempDir, 'project')
    const root = join(tempDir, 'memory')
    mkdirSync(join(project, 'src'), { recursive: true })
    writeFileSync(join(project, 'src/worker.js'), 'export const POOL_SIZE = 4\n')
    writeFileSync(join(project, 'src/storage.js'), 'export const WAL_SYNC = "NORMAL"\n')
    writeFileSync(join(project, 'src/router.js'), 'export const ROUTE_LIMIT = 64\n')
    ownedEngine = new AgentMemory({
      root,
      cwd: project,
      sessionId: 'epistemic-gt-record-sess',
      levels: ['l2', 'l3'],
    })
    classifyFn = (sample) => classifySampleViaMemexEngine(ownedEngine, sample)
  }

  const categories = ['user_constraint', 'design_decision', 'verified_receipt', 'hypothesis_or_plan']
  const catBuckets = Object.fromEntries(
    categories.map((cat) => [cat, { numerator: 0, denominator: 0, rate: null }]),
  )
  let numerator = 0
  const misclassified = []

  try {
    for (const sample of list) {
      const expected = sample.expectedStatus
      if (!catBuckets[expected]) {
        catBuckets[expected] = { numerator: 0, denominator: 0, rate: null }
      }
      catBuckets[expected].denominator += 1

      let actual
      try {
        actual = classifyFn(sample)
      } catch (err) {
        actual = `error:${err?.message ?? 'unknown'}`
      }

      if (actual === expected) {
        numerator += 1
        catBuckets[expected].numerator += 1
      } else {
        misclassified.push({
          id: sample.id,
          expectedStatus: expected,
          actualStatus: actual,
          description: sample.description,
        })
      }
    }

    for (const bucket of Object.values(catBuckets)) {
      bucket.rate = bucket.denominator > 0
        ? Number((bucket.numerator / bucket.denominator).toFixed(6))
        : null
    }

    return {
      numerator,
      denominator: list.length,
      rate: Number((numerator / list.length).toFixed(6)),
      status: 'measured',
      perCategory: catBuckets,
      misclassified,
    }
  } finally {
    if (ownedEngine) ownedEngine.close()
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  }
}

function readLinuxProcVmStatus(pidOrSelf = 'self') {
  if (!HAS_LINUX_PROC) return null
  try {
    const raw = readFileSync(`/proc/${pidOrSelf}/status`, 'utf8')
    const hwmMatch = raw.match(/^VmHWM:\s+(\d+)\s+kB/m)
    const rssMatch = raw.match(/^VmRSS:\s+(\d+)\s+kB/m)
    const pidMatch = raw.match(/^Pid:\s+(\d+)/m)
    const ppidMatch = raw.match(/^PPid:\s+(\d+)/m)
    return {
      pid: pidMatch ? Number(pidMatch[1]) : null,
      ppid: ppidMatch ? Number(ppidMatch[1]) : null,
      vmHwmMiB: hwmMatch ? Number(hwmMatch[1]) / 1024 : null,
      vmRssMiB: rssMatch ? Number(rssMatch[1]) / 1024 : null,
    }
  } catch {
    return null
  }
}

function discoverDirectChildPids(parentPid = process.pid) {
  const childPids = new Set()
  if (HAS_LINUX_PROC) {
    try {
      const taskDir = `/proc/${parentPid}/task`
      if (existsSync(taskDir)) {
        for (const tid of readdirSync(taskDir)) {
          const chPath = `${taskDir}/${tid}/children`
          if (existsSync(chPath)) {
            const raw = readFileSync(chPath, 'utf8').trim()
            if (raw) {
              for (const tok of raw.split(/\s+/)) {
                const pid = Number(tok)
                if (Number.isSafeInteger(pid) && pid > 0) childPids.add(pid)
              }
            }
          }
        }
      }
    } catch {}

    if (childPids.size === 0) {
      try {
        for (const entry of readdirSync('/proc')) {
          if (!/^\d+$/.test(entry)) continue
          const pid = Number(entry)
          if (pid === parentPid) continue
          const statRaw = readFileSync(`/proc/${pid}/stat`, 'utf8')
          const closeParen = statRaw.lastIndexOf(')')
          if (closeParen === -1) continue
          const after = statRaw.slice(closeParen + 2).trim().split(/\s+/)
          const ppid = Number(after[1])
          if (ppid === parentPid) childPids.add(pid)
        }
      } catch {}
    }
    return [...childPids]
  }

  try {
    const out = execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8', timeout: 1500 })
    for (const line of out.split('\n')) {
      const parts = line.trim().split(/\s+/)
      if (parts.length >= 2 && Number(parts[1]) === parentPid) {
        const pid = Number(parts[0])
        if (Number.isSafeInteger(pid) && pid > 0) childPids.add(pid)
      }
    }
  } catch {}
  return [...childPids]
}

function resolveChildPidBySessionTag(parentPid, sessionName, excludePids = new Set()) {
  const candidates = discoverDirectChildPids(parentPid)
  if (HAS_LINUX_PROC) {
    for (const pid of candidates) {
      try {
        const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean)
        const sIdx = argv.indexOf('--session')
        if (sIdx !== -1 && argv[sIdx + 1] === sessionName) {
          return pid
        }
      } catch {}
    }
  }
  const novel = candidates.filter((p) => !excludePids.has(p))
  return novel.length === 1 ? novel[0] : (novel[0] ?? null)
}

function readPosixChildRssMiB(pid) {
  const procVm = readLinuxProcVmStatus(pid)
  if (procVm && (procVm.vmRssMiB !== null || procVm.vmHwmMiB !== null)) {
    return procVm
  }
  if (process.platform === 'win32') return null
  try {
    const out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000 }).trim()
    const kib = Number(out)
    if (Number.isFinite(kib) && kib >= 0) {
      const mib = kib / 1024
      return { pid, ppid: null, vmRssMiB: mib, vmHwmMiB: mib }
    }
  } catch {}
  return null
}

/**
 * MR-07: Cross-platform + Linux `/proc` high-water memory sampler.
 * Tracks:
 *   - `parentPeakRssMiB` (`Math.max` of periodic + stage-hook `process.memoryUsage.rss()`
 *      and Linux `/proc/self/status` `VmHWM` when present)
 *   - `parentEndRssMiB` (live parent RSS at stop, proving peak != end)
 *   - `processGroupConcurrentPeakRssMiB` (true simultaneous live RSS sum across
 *      parent + all concurrently alive MCP child processes at the same sample tick;
 *      NEVER sums non-simultaneous peaks of exited child processes!)
 *   - `mcpChildrenPeakRssMiB` (attributed per-child `VmHWM` / peak RSS list)
 */
export class MemoryWatermarkSampler {
  constructor({ intervalMs = 15, parentPid = process.pid } = {}) {
    this.intervalMs = Math.max(5, Number(intervalMs) || 15)
    this.parentPid = parentPid
    this.timer = null
    this.sampleCount = 0
    this.baselineVmHwmCeilingMiB = null
    this.useIncrementalNodePeakOnly = false
    this.parentBaselineRssMiB = null
    this.maxSampledParentLiveMiB = 0
    this.maxSampledParentManagedMiB = 0
    this.maxObservedKernelVmHwmMiB = 0
    this.maxConcurrentGroupLiveMiB = 0
    this.registeredChildren = new Map() // pid -> { pid, session, peakRssMiB, lastRssMiB, source }
  }

  start({ ignorePreExistingKernelHwm = false } = {}) {
    this.useIncrementalNodePeakOnly = Boolean(ignorePreExistingKernelHwm)
    if (HAS_LINUX_PROC && ignorePreExistingKernelHwm) {
      const initial = readLinuxProcVmStatus(this.parentPid === process.pid ? 'self' : this.parentPid)
      this.baselineVmHwmCeilingMiB = initial?.vmHwmMiB ?? null
    }
    this.sample('start')
    if (this.timer === null) {
      this.timer = setInterval(() => {
        this.sample('timer')
      }, this.intervalMs)
      this.timer.unref?.()
    }
    return this
  }

  registerChild({ pid, session }) {
    if (!Number.isSafeInteger(pid) || pid <= 0) return
    const existing = this.registeredChildren.get(pid)
    this.registeredChildren.set(pid, {
      pid,
      session: session ?? existing?.session ?? `child-${pid}`,
      peakRssMiB: existing?.peakRssMiB ?? 0,
      lastRssMiB: existing?.lastRssMiB ?? 0,
      source: HAS_LINUX_PROC ? 'linux_proc_vmhwm' : 'posix_ps_rss',
    })
  }

  sample(_stage = 'tick') {
    this.sampleCount += 1
    const mem = process.memoryUsage()
    const nodeRssMiB = mem.rss / (1024 * 1024)
    const managedMiB = (mem.heapUsed + mem.external) / (1024 * 1024)
    const selfProc = this.parentPid === process.pid
      ? readLinuxProcVmStatus('self')
      : readLinuxProcVmStatus(this.parentPid)

    const parentLiveMiB = selfProc?.vmRssMiB !== null && selfProc?.vmRssMiB !== undefined
      ? Math.max(nodeRssMiB, selfProc.vmRssMiB)
      : nodeRssMiB
    if (this.parentBaselineRssMiB === null) {
      this.parentBaselineRssMiB = parentLiveMiB
    }
    this.maxSampledParentLiveMiB = Math.max(this.maxSampledParentLiveMiB, parentLiveMiB)
    this.maxSampledParentManagedMiB = Math.max(this.maxSampledParentManagedMiB, managedMiB)

    if (selfProc?.vmHwmMiB !== null && selfProc?.vmHwmMiB !== undefined) {
      if (
        !this.useIncrementalNodePeakOnly
        || this.baselineVmHwmCeilingMiB === null
        || selfProc.vmHwmMiB > this.baselineVmHwmCeilingMiB + 0.5
      ) {
        this.maxObservedKernelVmHwmMiB = Math.max(this.maxObservedKernelVmHwmMiB, selfProc.vmHwmMiB)
      }
    }

    // Measure live concurrent RSS of all currently alive child processes at this exact tick
    const candidateChildPids = new Set([
      ...this.registeredChildren.keys(),
      ...discoverDirectChildPids(this.parentPid),
    ])
    let concurrentChildrenLiveSumMiB = 0
    for (const pid of candidateChildPids) {
      const childVm = readPosixChildRssMiB(pid)
      if (!childVm) continue
      const liveMiB = childVm.vmRssMiB ?? 0
      const peakMiB = Math.max(liveMiB, childVm.vmHwmMiB ?? 0)
      concurrentChildrenLiveSumMiB += liveMiB

      const prev = this.registeredChildren.get(pid)
      this.registeredChildren.set(pid, {
        pid,
        session: prev?.session ?? `child-${pid}`,
        peakRssMiB: Math.max(prev?.peakRssMiB ?? 0, peakMiB),
        lastRssMiB: liveMiB,
        source: HAS_LINUX_PROC ? 'linux_proc_vmhwm' : 'posix_ps_rss',
      })
    }

    const concurrentGroupNowMiB = parentLiveMiB + concurrentChildrenLiveSumMiB
    this.maxConcurrentGroupLiveMiB = Math.max(this.maxConcurrentGroupLiveMiB, concurrentGroupNowMiB)
  }

  stop() {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
    this.sample('stop')

    const endMem = process.memoryUsage()
    const endNodeRssMiB = endMem.rss / (1024 * 1024)
    const parentEndManagedMiB = Number(((endMem.heapUsed + endMem.external) / (1024 * 1024)).toFixed(2))
    const parentPeakManagedMiB = Number(Math.max(this.maxSampledParentManagedMiB, parentEndManagedMiB).toFixed(2))
    const endProc = this.parentPid === process.pid
      ? readLinuxProcVmStatus('self')
      : readLinuxProcVmStatus(this.parentPid)
    const parentEndRssMiB = Number(
      (endProc?.vmRssMiB !== null && endProc?.vmRssMiB !== undefined ? endProc.vmRssMiB : endNodeRssMiB).toFixed(2),
    )
    const parentBaselineRssMiB = Number((this.parentBaselineRssMiB ?? parentEndRssMiB).toFixed(2))
    const parentPeakRssMiB = Number(
      Math.max(this.maxSampledParentLiveMiB, this.maxObservedKernelVmHwmMiB, parentEndRssMiB).toFixed(2),
    )
    const processGroupConcurrentPeakRssMiB = Number(
      Math.max(this.maxConcurrentGroupLiveMiB, parentPeakRssMiB).toFixed(2),
    )
    const mcpChildrenPeakRssMiB = [...this.registeredChildren.values()].map((c) => ({
      session: c.session,
      pid: c.pid,
      peakRssMiB: Number(c.peakRssMiB.toFixed(2)),
      source: c.source,
    }))

    return {
      parentBaselineRssMiB,
      parentPeakRssMiB,
      parentEndRssMiB,
      parentPeakManagedMiB,
      parentEndManagedMiB,
      processGroupConcurrentPeakRssMiB,
      mcpChildrenPeakRssMiB,
      sampleCount: this.sampleCount,
      intervalMs: this.intervalMs,
      samplingMethod: HAS_LINUX_PROC
        ? `periodic_${this.intervalMs}ms_plus_linux_proc_vmhwm_and_concurrent_vmrss`
        : `periodic_${this.intervalMs}ms_process_rss_plus_posix_ps`,
    }
  }
}

function collectRunIdentity({ repoRoot = REPO_ROOT, totalRequests = 0, expectedRejections = 0, unexpectedFailures = 0 } = {}) {
  let gitHeadCommit = resolveGitHeadCommitSync(repoRoot)
  let gitBranch = 'unknown'
  let worktreeDirty = false
  let worktreeDirtyEntriesCount = 0

  try {
    if (!gitHeadCommit) {
      gitHeadCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', timeout: 2000 }).trim()
    }
    gitBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot, encoding: 'utf8', timeout: 2000 }).trim()
    const statusOut = execFileSync('git', ['status', '--porcelain'], { cwd: repoRoot, encoding: 'utf8', timeout: 2000 })
    const dirtyLines = statusOut.split('\n').map((l) => l.trim()).filter(Boolean)
    worktreeDirtyEntriesCount = dirtyLines.length
    worktreeDirty = dirtyLines.length > 0
  } catch {}

  const cpus = os.cpus() ?? []
  return {
    gitHeadCommit: gitHeadCommit ?? 'unknown',
    gitShortCommit: gitHeadCommit ? gitHeadCommit.slice(0, 7) : 'unknown',
    gitBranch,
    worktreeDirty,
    worktreeDirtyEntriesCount,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    cpuModel: cpus[0]?.model ? cpus[0].model.trim() : 'unknown',
    cpuLogicalCores: cpus.length || (typeof os.availableParallelism === 'function' ? os.availableParallelism() : 1),
    totalMemoryGiB: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
    workloadBudget: {
      track1Compactions: 20,
      track1BudgetTokens: 1600,
      track1MaterializeSamplesAt10: 25,
      track1MaterializeSamplesAt20: 25,
      track2McpChildProcesses: 4,
      track2CoordinatedModules: 4,
      epistemicGroundTruthSamples: EPISTEMIC_GROUND_TRUTH_SAMPLES.length,
    },
    requestAccounting: {
      totalRequests,
      succeededRequests: Math.max(0, totalRequests - expectedRejections - unexpectedFailures),
      expectedProtocolRejections: expectedRejections,
      failedRequests: unexpectedFailures,
    },
  }
}

async function spawnMcpClient({ root, cwd, session, memorySampler, knownPids }) {
  const client = await createMcpStdioClient({
    args: ['--root', root, '--cwd', cwd, '--session', session, '--levels', 'l2,l3', '--context-tools'],
    clientName: session,
    clientVersion: '1.0',
  })
  const childPid = (Number.isSafeInteger(client.pid) && client.pid > 0)
    ? client.pid
    : resolveChildPidBySessionTag(process.pid, session, knownPids)
  if (childPid) {
    knownPids.add(childPid)
    memorySampler?.registerChild({ pid: childPid, session })
  }
  memorySampler?.sample(`spawned:${session}`)

  return {
    session,
    pid: childPid,
    listTools: () => client.listTools(),
    callToolTimed: async (name, args = {}) => {
      const dispatchEpochMs = Date.now()
      const t0 = performance.now()
      const result = await client.callTool(name, args)
      const t1 = performance.now()
      const completeEpochMs = Date.now()
      return {
        result,
        elapsedMs: t1 - t0,
        dispatchPerfMs: t0,
        completePerfMs: t1,
        dispatchEpochMs,
        completeEpochMs,
      }
    },
    close: () => client.close(),
  }
}

/**
 * MR-04: Pre-lock filesystem barrier aligning all participating MCP child
 * processes at a verified ready checkpoint before simultaneously dispatching
 * competing JSON-RPC writes over their independent stdio pipes.
 */
async function executeFileBarrierSimultaneousRound({ barrierRoot, roundName, participants }) {
  const stageDir = join(barrierRoot, roundName)
  mkdirSync(stageDir, { recursive: true })
  const releasePath = join(stageDir, 'barrier.release')

  let releaseGateResolve
  const releaseGate = new Promise((res) => {
    releaseGateResolve = res
  })
  let readyArrivals = 0

  const tasks = participants.map(async (p, index) => {
    // Warm up the child process event loop before signaling barrier readiness
    await p.client.listTools()
    const readyFile = join(stageDir, `ready-${index}-${p.client.session}.json`)
    writeFileSync(
      readyFile,
      JSON.stringify({
        session: p.client.session,
        pid: p.client.pid,
        readyAtEpochMs: Date.now(),
      }),
    )
    readyArrivals += 1
    if (readyArrivals === participants.length) {
      writeFileSync(releasePath, JSON.stringify({ releasedAtEpochMs: Date.now(), participants: participants.length }))
      releaseGateResolve()
    }
    await releaseGate
    if (!existsSync(releasePath)) {
      throw new Error(`Barrier violation: release marker missing for ${roundName}`)
    }
    const callOut = await p.client.callToolTimed(p.toolName, p.toolArgs)
    return {
      session: p.client.session,
      pid: p.client.pid,
      ...callOut,
    }
  })

  const responses = await Promise.all(tasks)
  const readyFilesOnDisk = readdirSync(stageDir).filter((f) => f.startsWith('ready-') && f.endsWith('.json')).length
  const minStart = Math.min(...responses.map((r) => r.dispatchPerfMs))
  const maxStart = Math.max(...responses.map((r) => r.dispatchPerfMs))
  const minEnd = Math.min(...responses.map((r) => r.completePerfMs))

  let overlappingRequestPairs = 0
  for (let i = 0; i < responses.length; i += 1) {
    for (let j = i + 1; j < responses.length; j += 1) {
      const overlapStart = Math.max(responses[i].dispatchPerfMs, responses[j].dispatchPerfMs)
      const overlapEnd = Math.min(responses[i].completePerfMs, responses[j].completePerfMs)
      if (overlapStart <= overlapEnd) overlappingRequestPairs += 1
    }
  }

  return {
    roundName,
    barrierSynchronized: readyFilesOnDisk === participants.length && existsSync(releasePath),
    barrierReadyFilesVerified: readyFilesOnDisk,
    maxDispatchSkewMs: Number((maxStart - minStart).toFixed(3)),
    overlapWindowMs: Number(Math.max(0, minEnd - maxStart).toFixed(3)),
    overlappingRequestPairs,
    responses,
    requestWindows: responses.map((r) => ({
      session: r.session,
      pid: r.pid,
      dispatchOffsetMs: Number((r.dispatchPerfMs - minStart).toFixed(3)),
      completeOffsetMs: Number((r.completePerfMs - minStart).toFixed(3)),
      elapsedMs: Number(r.elapsedMs.toFixed(3)),
      isError: Boolean(r.result?.isError),
    })),
  }
}

function runMultiCompactionTrack({ memorySampler } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'memex-w4-track1-'))
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(join(project, 'src'), { recursive: true })

  // Simulate a real .git directory so R4/R6 pure-fs Git HEAD auto-resolution is exercised end-to-end
  mkdirSync(join(project, '.git/refs/heads'), { recursive: true })
  writeFileSync(join(project, '.git/HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(project, '.git/refs/heads/main'), '11e6a7a20cafdbc3d88006a4809750c9b007f1d3\n')

  const moduleFiles = {
    'src/storage.js': 'export const WAL_SYNC = "NORMAL"\n',
    'src/router.js': 'export const ROUTE_LIMIT = 64\n',
    'src/auth.js': 'export const TOKEN_TTL_SEC = 900\n',
    'src/worker.js': 'export const POOL_SIZE = 4\n',
  }
  for (const [rel, content] of Object.entries(moduleFiles)) {
    writeFileSync(join(project, rel), content)
  }

  const engine = new AgentMemory({ root, cwd: project, sessionId: 'long-build-sess', levels: ['l2', 'l3'] })
  const budgetTokens = 1600
  const checkpointsToInspect = new Set([1, 3, 6, 10, 15, 20])
  const checkpointResults = []

  // Seed L3 project_goal so KV anchor slot 0.1 is populated alongside rolling session ledgers (0.2, 0.3)
  engine.writeProjectShared({
    projectRole: 'project_goal',
    topicKey: 'goal:memex-v068',
    title: 'Zero external runtime dependencies on Node >=24',
    body: 'Keep SQLite WAL + pure Node stdlib across all Extra-Context mechanisms.',
  })

  const activeConstraintMarkers = new Set()
  const retractedConstraintMarkers = new Set()
  const rejectedMarkers = []
  const supersededDecisionMarkers = []
  const epochDecisionIds = new Map()
  const trackedReceipts = []
  const compactionArchives = []
  let expectedUnarchivedGaps = 0
  let conflictPairIds = null
  const allRawTurns = []
  let matLatencyAt10 = null
  let totalTrack1Operations = 0

  try {
    for (let epoch = 1; epoch <= 20; epoch += 1) {
      const lines = []

      // Epochs 1, 3, 5, 7, 9, 13, 17 add durable user constraints
      if ([1, 3, 5, 7, 9, 13, 17].includes(epoch)) {
        const marker = epoch === 5 ? 'CONSTRAINT_TEMP_FREEZE_E5' : `CONSTRAINT_EPOCH_${epoch}_INVARIANT`
        activeConstraintMarkers.add(marker)
        const userMsg = `必须严格遵守架构约束 ${marker}：保持单机 SQLite WAL 与确定性预算装配。`
        lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: userMsg } }))
        allRawTurns.push(`User: ${userMsg}`)
      }

      // Epoch 12 explicitly retracts epoch 5's temporary constraint (R1 retraction verification!)
      if (epoch === 12) {
        activeConstraintMarkers.delete('CONSTRAINT_TEMP_FREEZE_E5')
        retractedConstraintMarkers.add('CONSTRAINT_TEMP_FREEZE_E5')
        const retractMsg = '取消约束 CONSTRAINT_TEMP_FREEZE_E5：临时冻结已解除。'
        lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: retractMsg } }))
        allRawTurns.push(`User: ${retractMsg}`)
      }

      // Epochs 1, 4, 8, 14, 19 record explicit rejected approaches
      if ([1, 4, 8, 14, 19].includes(epoch)) {
        const rejMarker = `REJECTED_PATH_EPOCH_${epoch}`
        rejectedMarkers.push(rejMarker)
        const rejMsg = `不要使用 ${rejMarker}（实测导致锁竞争回退），严禁在后续轮次重试该方案。`
        lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: rejMsg } }))
        allRawTurns.push(`User: ${rejMsg}`)
      }

      // Epoch 11 tests R6 `is_error: true` tool result containing misleading "OK" prefix
      if (epoch === 11) {
        lines.push(JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'call_err_e11', name: 'Bash', input: { command: 'node broken-migration.js' } }],
          },
        }))
        lines.push(JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'call_err_e11', is_error: true, content: 'OK banner printed before fatalERR_MIGRATION_ABORT_E11' }],
          },
        }))
        rejectedMarkers.push('ERR_MIGRATION_ABORT_E11')
      }

      // Epoch 12 tests R6 automatic PreCompact fileDigests anchoring on `src/worker.js`
      if (epoch === 12) {
        lines.push(JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'call_worker_e12', name: 'Bash', input: { command: 'node --test src/worker.js' } }],
          },
        }))
        lines.push(JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'call_worker_e12', content: 'worker pool suite all passed (exit code: 0)' }],
          },
        }))
      }

      // Realistic build discussion & tool calls (~16 turns per epoch -> >350 canonical events by epoch 20)
      for (let step = 1; step <= 8; step += 1) {
        const fillerAssistant = `Epoch ${epoch} build step ${step}: auditing module boundaries, index plans, and edge-case invariants for component_${epoch}_${step}. ` + 'Detailed build log entry. '.repeat(8)
        const callId = `call_e${epoch}_s${step}`
        lines.push(JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'text', text: fillerAssistant },
              { type: 'tool_use', id: callId, name: 'Bash', input: { command: `node --test suite_${epoch}_${step}.mjs` } },
            ],
          },
        }))
        const toolOut = `suite_${epoch}_${step}: 12 assertions executed (exit code: 0)`
        lines.push(JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: callId, content: toolOut }],
          },
        }))
        allRawTurns.push(`Assistant: ${fillerAssistant}\nTool: ${toolOut}`)
      }

      // Inject unarchived binary/malformed spans at epochs 2, 8, 16
      if (epoch === 2 || epoch === 8 || epoch === 16) {
        lines.push(JSON.stringify({
          type: 'user',
          message: {
            role: 'user',
            content: [{ type: 'image', source: { type: 'base64', data: 'iVBORw0KGgoAAAANSUhEUg==' } }],
          },
        }))
        lines.push('{ truncated_jsonl_span_during_crash')
        expectedUnarchivedGaps += 2
      }

      lines.push(JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: `Next step: 待验证假设 HYPOTHESIS_E${epoch} 尚未运行基准测试。` },
      }))

      const rawTranscript = lines.join('\n')
      // Omit explicit `epoch` so R1 monotonic auto-epoching is verified across all 20 compactions!
      const cap = engine.captureCompaction({
        rawTranscript,
        compactionId: `cmp-auto-${epoch}`,
        trigger: 'auto',
      })
      totalTrack1Operations += 1
      if (cap.boundary.epoch !== epoch) {
        throw new Error(`Auto-epoch mismatch: expected ${epoch}, got ${cap.boundary.epoch}`)
      }

      const expectedParsed = parseHostTranscriptToCanonicalEvents(rawTranscript, {
        sessionId: 'long-build-sess',
        recordId: cap.archiveRecordId,
      })
      compactionArchives.push({
        epoch,
        archiveRecordId: cap.archiveRecordId,
        expectedEvents: expectedParsed.events,
      })

      if (epoch === 12) {
        const autoRecId = cap.derivedIds.find((id) => {
          const r = engine.store.get(id)
          return r?.provenance?.receipt?.toolCallId === 'call_worker_e12'
        })
        if (autoRecId) trackedReceipts.push({ id: autoRecId, file: 'src/worker.js', mutatedAtEpoch: 14 })
      }

      // Architectural decision evolution: v1 (e1) -> v2 (e3) -> v3 (e6) -> v4 (e15)
      if (epoch === 1) {
        const d1 = engine.write({
          scope: 'session', kind: 'decision', title: 'Batch queue flush interval (v1)',
          summary: 'DECISION_V1_FLUSH_500MS', body: 'Use 500ms flush interval (DECISION_V1_FLUSH_500MS).',
          provenance: { epistemicStatus: 'design_decision' },
        })
        epochDecisionIds.set(1, d1.id)
      } else if (epoch === 3) {
        engine.setStatus(epochDecisionIds.get(1), 'superseded')
        supersededDecisionMarkers.push('DECISION_V1_FLUSH_500MS')
        const d2 = engine.write({
          scope: 'session', kind: 'decision', title: 'Batch queue flush interval (v2)',
          summary: 'DECISION_V2_FLUSH_120MS', body: 'Use 120ms flush interval (DECISION_V2_FLUSH_120MS).',
          links: { supersedes: [epochDecisionIds.get(1)] },
          provenance: { epistemicStatus: 'design_decision' },
        })
        epochDecisionIds.set(3, d2.id)
      } else if (epoch === 6) {
        engine.setStatus(epochDecisionIds.get(3), 'superseded')
        supersededDecisionMarkers.push('DECISION_V2_FLUSH_120MS')
        const d3 = engine.write({
          scope: 'session', kind: 'decision', title: 'Batch queue flush interval (v3)',
          summary: 'DECISION_V3_ADAPTIVE_40MS', body: 'Use adaptive 40ms flush interval (DECISION_V3_ADAPTIVE_40MS).',
          links: { supersedes: [epochDecisionIds.get(3)] },
          provenance: { epistemicStatus: 'design_decision' },
        })
        epochDecisionIds.set(6, d3.id)
      } else if (epoch === 15) {
        engine.setStatus(epochDecisionIds.get(6), 'superseded')
        supersededDecisionMarkers.push('DECISION_V3_ADAPTIVE_40MS')
        const d4 = engine.write({
          scope: 'session', kind: 'decision', title: 'Batch queue flush interval (v4)',
          summary: 'DECISION_V4_EVENT_DRIVEN_10MS', body: 'Use event-driven 10ms micro-batch (DECISION_V4_EVENT_DRIVEN_10MS).',
          links: { supersedes: [epochDecisionIds.get(6)] },
          provenance: { epistemicStatus: 'design_decision' },
        })
        epochDecisionIds.set(15, d4.id)
      }

      // Explicit file-anchored receipts & subsequent worktree mutations
      if (epoch === 1) {
        const rStorage = engine.write({
          scope: 'session', kind: 'artifact', title: 'Storage WAL benchmark receipt',
          body: 'src/storage.js verified under WAL_SYNC=NORMAL.',
          provenance: {
            epistemicStatus: 'verified_receipt',
            receipt: { toolName: 'node:test', exitCode: 0, gitCommit: '11e6a7a', fileDigests: { 'src/storage.js': sha256(moduleFiles['src/storage.js']) } },
          },
        })
        trackedReceipts.push({ id: rStorage.id, file: 'src/storage.js', mutatedAtEpoch: 4 })

        const rAuth = engine.write({
          scope: 'session', kind: 'artifact', title: 'Auth TTL unit receipt',
          body: 'src/auth.js verified with TOKEN_TTL_SEC=900.',
          provenance: {
            epistemicStatus: 'verified_receipt',
            receipt: { toolName: 'node:test', exitCode: 0, gitCommit: '11e6a7a', fileDigests: { 'src/auth.js': sha256(moduleFiles['src/auth.js']) } },
          },
        })
        trackedReceipts.push({ id: rAuth.id, file: 'src/auth.js', mutatedAtEpoch: null })
      }
      if (epoch === 3) {
        const rRouter = engine.write({
          scope: 'session', kind: 'artifact', title: 'Router capacity receipt',
          body: 'src/router.js verified at ROUTE_LIMIT=64.',
          provenance: {
            epistemicStatus: 'verified_receipt',
            receipt: { toolName: 'node:test', exitCode: 0, gitCommit: '11e6a7a', fileDigests: { 'src/router.js': sha256(moduleFiles['src/router.js']) } },
          },
        })
        trackedReceipts.push({ id: rRouter.id, file: 'src/router.js', mutatedAtEpoch: 6 })
      }

      if (epoch === 4) writeFileSync(join(project, 'src/storage.js'), 'export const WAL_SYNC = "FULL" // mutated in epoch 4\n')
      if (epoch === 6) writeFileSync(join(project, 'src/router.js'), 'export const ROUTE_LIMIT = 256 // mutated in epoch 6\n')
      if (epoch === 14) writeFileSync(join(project, 'src/worker.js'), 'export const POOL_SIZE = 16 // mutated in epoch 14\n')

      // Dual-side specification conflict injected at epoch 3
      if (epoch === 3) {
        const pad = 'Protocol framing clause detail. '.repeat(28)
        const cA = engine.write({
          scope: 'session', kind: 'decision', title: 'Retry backoff ceiling (spec-A)',
          summary: 'CONFLICT_SIDE_A_MAX_2000MS',
          body: `Max retry backoff is 2000ms (CONFLICT_SIDE_A_MAX_2000MS).\n${pad}`,
          provenance: { epistemicStatus: 'design_decision', evidence: { source: 'spec://rpc/retry-ceiling', version: 'v1-a' } },
        })
        const cB = engine.write({
          scope: 'session', kind: 'decision', title: 'Retry backoff ceiling (spec-B)',
          summary: 'CONFLICT_SIDE_B_MAX_8000MS',
          body: `Max retry backoff is 8000ms (CONFLICT_SIDE_B_MAX_8000MS).\n${pad}`,
          provenance: { epistemicStatus: 'design_decision', evidence: { source: 'spec://rpc/retry-ceiling', version: 'v1-b' } },
        })
        conflictPairIds = [cA.id, cB.id]
        allRawTurns.push(`Spec A: CONFLICT_SIDE_A_MAX_2000MS\n${'filler '.repeat(600)}\nSpec B: CONFLICT_SIDE_B_MAX_8000MS`)
      }

      if (epoch === 10) {
        const samples10 = []
        for (let i = 0; i < 25; i += 1) {
          const t0 = performance.now()
          engine.materializeContext({
            query: `架构约束 Batch queue flush Retry backoff step ${i}`,
            budgetTokens,
            enforceTotalBudget: true,
            worktree: { cwd: project },
          })
          samples10.push(performance.now() - t0)
          totalTrack1Operations += 1
        }
        matLatencyAt10 = summarizeLatencies(samples10)
      }

      if (checkpointsToInspect.has(epoch)) {
        const activeArr = [...activeConstraintMarkers]
        const fullRawText = allRawTurns.join('\n')
        const rollingTailText = fullRawText.slice(-budgetTokens * 4)
        const baselineConstraintHits = activeArr.filter((m) => rollingTailText.includes(m)).length
        const baselineRejectedHits = rejectedMarkers.filter((m) => rollingTailText.includes(m)).length

        const mat = engine.materializeContext({
          query: '架构约束 严禁重试方案 Batch queue flush Retry backoff Storage Router Worker',
          budgetTokens,
          enforceTotalBudget: true,
          worktree: { cwd: project },
        })
        totalTrack1Operations += 1

        const memexConstraintHits = activeArr.filter((m) => mat.text.includes(m)).length
        const leakedRetracted = [...retractedConstraintMarkers].filter((m) => mat.text.includes(m)).length
        const memexRejectedHits = rejectedMarkers.filter((m) => mat.text.includes(m)).length
        const leakedSuperseded = supersededDecisionMarkers.filter((m) => mat.text.includes(m)).length

        const expectedStale = trackedReceipts.filter((r) => r.mutatedAtEpoch !== null && r.mutatedAtEpoch <= epoch)
        const detectedStaleIds = new Set(mat.staleReceipts.map((s) => s.id))
        const detectedStaleCount = expectedStale.filter((r) => detectedStaleIds.has(r.id)).length

        let singleSidedConflict = 0
        const conflictApplicable = conflictPairIds !== null
        if (conflictApplicable) {
          const hasBoth = mat.text.includes('CONFLICT_SIDE_A_MAX_2000MS') && mat.text.includes('CONFLICT_SIDE_B_MAX_8000MS')
          if (!hasBoth) singleSidedConflict = 1
        }

        const totalFlaggedGaps = mat.compactionOmissions.reduce((acc, item) => acc + Number(item.unarchivedCount ?? 0), 0)
        const pinnedCardCount = engine.list({ status: 'pinned', limit: 100, includeStatus: true }).length

        // MR-05 (4): Strict `0/0` `not_applicable` semantics on checkpoints without mutated receipts or unarchived gaps
        const staleAudit = buildRatioAudit(detectedStaleCount, expectedStale.length)
        const gapAudit = buildRatioAudit(totalFlaggedGaps, expectedUnarchivedGaps)

        checkpointResults.push({
          compactionCount: epoch,
          budgetTokens,
          usedTokens: mat.tokens,
          withinBudget: mat.tokens <= budgetTokens,
          pinnedCardsInStore: pinnedCardCount,
          leadingAnchorBytes: mat.leadingAnchorBytes,
          conflictApplicable,
          baselineRollingTail: {
            activeConstraintRecall: Number((baselineConstraintHits / activeArr.length).toFixed(4)),
            rejectedOptionRecall: Number((baselineRejectedHits / rejectedMarkers.length).toFixed(4)),
            staleReceiptDetectionStatus: staleAudit.status,
            staleReceiptDetectionRate: expectedStale.length === 0 ? null : 0,
          },
          memexV068: {
            activeConstraintHits: memexConstraintHits,
            activeConstraintTotal: activeArr.length,
            activeConstraintRecall: Number((memexConstraintHits / activeArr.length).toFixed(4)),
            retractedConstraintLeakCount: leakedRetracted,
            rejectedOptionHits: memexRejectedHits,
            rejectedOptionTotal: rejectedMarkers.length,
            rejectedOptionRecall: Number((memexRejectedHits / rejectedMarkers.length).toFixed(4)),
            supersededLeakageCount: leakedSuperseded,
            singleSidedConflictCount: singleSidedConflict,
            expectedStaleReceipts: expectedStale.length,
            detectedStaleReceipts: detectedStaleCount,
            staleReceiptDetectionStatus: staleAudit.status,
            staleReceiptDetection: {
              numerator: staleAudit.numerator,
              denominator: staleAudit.denominator,
              applicableRate: staleAudit.applicableRate,
              status: staleAudit.status,
            },
            staleReceiptDetectionRate: staleAudit.applicableRate,
            expectedUnarchivedGaps,
            flaggedUnarchivedGaps: totalFlaggedGaps,
            unarchivedGapAccountingStatus: gapAudit.status,
            unarchivedGapAccounting: {
              numerator: gapAudit.numerator,
              denominator: gapAudit.denominator,
              applicableRate: gapAudit.applicableRate,
              status: gapAudit.status,
            },
            silentOmissionCount: Math.max(0, expectedUnarchivedGaps - totalFlaggedGaps),
          },
        })
      }
      memorySampler?.sample(`track1:epoch-${epoch}`)
    }

    // Direct MR-05 event-by-event archive fidelity & 1:1 tool_call/tool_result dependency pairing over all 20 epochs
    const allExpectedEvents = []
    const allRecoveredEvents = []
    for (const arch of compactionArchives) {
      const recovered = engine.store.listContextEvents(arch.archiveRecordId)
      allExpectedEvents.push(...arch.expectedEvents)
      allRecoveredEvents.push(...recovered)
    }
    const eventFidelityAudit = scoreEventFidelity(allExpectedEvents, allRecoveredEvents)
    const dependencyPairAudit = scoreDependencyPairCompleteness(allRecoveredEvents)

    // Measure materializeContext latency & KV leading-anchor stability at 20 compactions across 25 distinct queries
    const matLatencies20 = []
    const anchorHashes = new Set()
    for (let i = 0; i < 25; i += 1) {
      const t0 = performance.now()
      const m = engine.materializeContext({
        query: `Module build inspection query variation #${i} router storage worker`,
        budgetTokens,
        enforceTotalBudget: true,
        worktree: { cwd: project },
      })
      matLatencies20.push(performance.now() - t0)
      totalTrack1Operations += 1
      if (m.leadingAnchorHash) anchorHashes.add(m.leadingAnchorHash)
    }
    memorySampler?.sample('track1:complete')

    return {
      checkpoints: checkpointResults,
      eventFidelityAudit,
      dependencyPairAudit,
      materializeLatencyAt10Compactions: matLatencyAt10,
      materializeLatencyAt20Compactions: summarizeLatencies(matLatencies20),
      kvLeadingAnchorIdenticalAcross25Queries: anchorHashes.size === 1,
      totalTrack1Operations,
    }
  } finally {
    engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

async function runMultiConversationCoordinationTrack({ memorySampler } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'memex-w4-track2-'))
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  const barrierRoot = join(dir, 'barriers')
  mkdirSync(project, { recursive: true })
  mkdirSync(barrierRoot, { recursive: true })

  const knownPids = new Set(discoverDirectChildPids(process.pid))
  const convArch = await spawnMcpClient({ root, cwd: project, session: 'conv-arch', memorySampler, knownPids })
  const convImpl1 = await spawnMcpClient({ root, cwd: project, session: 'conv-impl-1', memorySampler, knownPids })
  const convImpl2 = await spawnMcpClient({ root, cwd: project, session: 'conv-impl-2', memorySampler, knownPids })
  const convVerify = await spawnMcpClient({ root, cwd: project, session: 'conv-verify', memorySampler, knownPids })
  const allClients = [convArch, convImpl1, convImpl2, convVerify]

  const publishLatencies = []
  const deltaLatencies = []
  let staleOverwriteLeakCount = 0
  let conflictsInjected = 0
  let conflictsDetected = 0
  let conflictsResolvedCleanly = 0
  let overlappingModuleWarningsDetected = 0
  let handoffRaceDuplicatePickups = 0
  let unverifiedL3PollutionCount = 0
  let crossSessionL2LeakCount = 0
  let totalRpcRequests = 0
  let expectedProtocolRejections = 0
  let unexpectedRpcFailures = 0

  try {
    // 1. Private L2 isolation check across parallel MCP sessions (sequential workflow check)
    const privWrite = await convArch.callToolTimed('memory_write', {
      scope: 'session',
      kind: 'open-thread',
      title: 'Private scratchpad hypothesis',
      body: 'PRIVATE_L2_ONLY_MARKER_8821: tentative idea in conv-arch.',
      epistemicStatus: 'hypothesis_or_plan',
    })
    totalRpcRequests += 1
    if (privWrite.result.isError) unexpectedRpcFailures += 1

    const implSearchPrivate = await convImpl1.callToolTimed('memory_search', { query: 'PRIVATE_L2_ONLY_MARKER_8821' })
    totalRpcRequests += 1
    if (implSearchPrivate.result.isError) unexpectedRpcFailures += 1
    if (implSearchPrivate.result.content[0].text.includes('PRIVATE_L2_ONLY_MARKER_8821')) {
      crossSessionL2LeakCount += 1
    }

    // 2. Attempt to publish unverified hypothesis as confirmed L3 interface_contract -> blocked
    const badPromote = await convArch.callToolTimed('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: 'contract:illegal-hypothesis',
      title: 'Unverified contract guess',
      body: 'Guessing schema fields without verification.',
      epistemicStatus: 'hypothesis_or_plan',
    })
    totalRpcRequests += 1
    if (badPromote.result.isError) expectedProtocolRejections += 1
    else unverifiedL3PollutionCount += 1

    // 3. Coordinated multi-module build flow across 4 modules (sequential multi-process workflow)
    let cursorImpl1 = 0
    let cursorVerify = 0
    const latestTopicState = new Map()
    let sequentialRpcChecks = 3

    for (let round = 1; round <= 4; round += 1) {
      const topicKey = `contract:module-${round}`
      const pub1 = await convArch.callToolTimed('memory_sync', {
        mode: 'publish',
        projectRole: 'interface_contract',
        topicKey,
        contractVersion: 'v1',
        modulePaths: [`src/module-${round}.js`],
        title: `Module ${round} contract v1`,
        body: `export function runModule${round}(ctx) -> Promise<{ ok: boolean }>`,
      })
      totalRpcRequests += 1
      sequentialRpcChecks += 1
      if (pub1.result.isError) unexpectedRpcFailures += 1
      publishLatencies.push(pub1.elapsedMs)
      latestTopicState.set(topicKey, {
        id: pub1.result.structuredContent.record.id,
        rev: pub1.result.structuredContent.record.revision,
      })

      const dImpl = await convImpl1.callToolTimed('memory_sync', { mode: 'delta', sinceRevision: cursorImpl1 })
      totalRpcRequests += 1
      sequentialRpcChecks += 1
      if (dImpl.result.isError) unexpectedRpcFailures += 1
      deltaLatencies.push(dImpl.elapsedMs)
      cursorImpl1 = dImpl.result.structuredContent.cursorRevision

      const prev = latestTopicState.get(topicKey)
      const pubFail = await convImpl1.callToolTimed('memory_sync', {
        mode: 'publish',
        projectRole: 'failed_attempt',
        topicKey: `deadend:module-${round}`,
        modulePaths: [`src/module-${round}.js`],
        title: `Module ${round} recursive lock dead-end`,
        body: `Avoid nested transaction in module ${round}; SQLITE_BUSY under parallel workers.`,
      })
      totalRpcRequests += 1
      sequentialRpcChecks += 1
      if (pubFail.result.isError) unexpectedRpcFailures += 1
      publishLatencies.push(pubFail.elapsedMs)

      const pub2 = await convImpl1.callToolTimed('memory_sync', {
        mode: 'publish',
        projectRole: 'interface_contract',
        topicKey,
        contractVersion: 'v2',
        supersedes: [prev.id],
        expectedTopicRevision: prev.rev,
        modulePaths: [`src/module-${round}.js`],
        title: `Module ${round} contract v2`,
        body: `export function runModule${round}(ctx, { signal }) -> Promise<{ ok: boolean, revision: number }>`,
      })
      totalRpcRequests += 1
      sequentialRpcChecks += 1
      if (pub2.result.isError) unexpectedRpcFailures += 1
      publishLatencies.push(pub2.elapsedMs)
      latestTopicState.set(topicKey, {
        id: pub2.result.structuredContent.record.id,
        rev: pub2.result.structuredContent.record.revision,
      })

      const dVer = await convVerify.callToolTimed('memory_sync', { mode: 'delta', sinceRevision: cursorVerify })
      totalRpcRequests += 1
      sequentialRpcChecks += 1
      if (dVer.result.isError) unexpectedRpcFailures += 1
      deltaLatencies.push(dVer.elapsedMs)
      cursorVerify = dVer.result.structuredContent.cursorRevision

      const pubMile = await convVerify.callToolTimed('memory_sync', {
        mode: 'publish',
        projectRole: 'verified_milestone',
        topicKey: `milestone:module-${round}`,
        modulePaths: [`src/module-${round}.js`],
        title: `Module ${round} contract v2 verified`,
        body: `24/24 contract assertions passed for module ${round}.`,
        epistemicStatus: 'verified_receipt',
        receipt: { toolName: 'node:test', exitCode: 0, gitCommit: 'c59959c' },
      })
      totalRpcRequests += 1
      sequentialRpcChecks += 1
      if (pubMile.result.isError) unexpectedRpcFailures += 1
      publishLatencies.push(pubMile.elapsedMs)
    }

    // 4. R7: Cross-topic overlapping modulePaths warning check (sequential)
    const overlapPub = await convImpl2.callToolTimed('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: 'contract:module-1-sidecar',
      contractVersion: 'v1',
      modulePaths: ['src/module-1.js', 'src/sidecar.js'],
      title: 'Sidecar contract sharing src/module-1.js',
      body: 'export function attachSidecar() {}',
    })
    totalRpcRequests += 1
    sequentialRpcChecks += 1
    if (overlapPub.result.isError) unexpectedRpcFailures += 1
    publishLatencies.push(overlapPub.elapsedMs)
    if (overlapPub.result.structuredContent.overlappingModuleContracts?.length > 0) {
      overlappingModuleWarningsDetected += 1
    }

    // 5. Sequential stale-base collision regression checks (explicitly classified under sequentialWorkflowChecks)
    conflictsInjected += 2
    const staleRev = 1
    let sequentialStaleConflictsDetected = 0

    const rejectCollision = await convVerify.callToolTimed('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: 'contract:module-1',
      contractVersion: 'v2-stale-reject',
      expectedTopicRevision: staleRev,
      onConflict: 'reject',
      title: 'Stale competing contract (reject mode)',
      body: 'export function runModule1Legacy() {}',
    })
    totalRpcRequests += 1
    sequentialRpcChecks += 1
    if (rejectCollision.result.isError) {
      conflictsDetected += 1
      sequentialStaleConflictsDetected += 1
      expectedProtocolRejections += 1
    } else {
      staleOverwriteLeakCount += 1
    }

    const mod2V2Id = latestTopicState.get('contract:module-2').id
    const flagCollision = await convImpl2.callToolTimed('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: 'contract:module-2',
      contractVersion: 'v2-competing-flag',
      expectedTopicRevision: staleRev,
      onConflict: 'flag',
      modulePaths: ['src/module-2.js'],
      title: 'Competing contract proposal (flag mode)',
      body: 'export function runModule2Streaming() {}',
    })
    totalRpcRequests += 1
    sequentialRpcChecks += 1
    publishLatencies.push(flagCollision.elapsedMs)
    let sequentialConflictResolved = 0
    if (!flagCollision.result.isError && flagCollision.result.structuredContent.conflictDetected === true) {
      conflictsDetected += 1
      sequentialStaleConflictsDetected += 1
      const competingId = flagCollision.result.structuredContent.record.id
      const resolveRes = await convArch.callToolTimed('memory_sync', {
        mode: 'resolve',
        topicKey: 'contract:module-2',
        resolvesRecordIds: [mod2V2Id, competingId],
        contractVersion: 'v3-unified',
        modulePaths: ['src/module-2.js'],
        title: 'Module 2 unified contract v3',
        body: 'export function runModule2(ctx, { signal, stream }) -> Promise<{ ok: boolean, revision: number }>',
      })
      totalRpcRequests += 1
      sequentialRpcChecks += 1
      if (resolveRes.result.isError) unexpectedRpcFailures += 1
      publishLatencies.push(resolveRes.elapsedMs)
      const afterResolveDelta = await convImpl1.callToolTimed('memory_sync', { mode: 'delta', sinceRevision: 0 })
      totalRpcRequests += 1
      sequentialRpcChecks += 1
      if (afterResolveDelta.result.isError) unexpectedRpcFailures += 1
      deltaLatencies.push(afterResolveDelta.elapsedMs)
      if (!resolveRes.result.isError && afterResolveDelta.result.structuredContent.activeConflicts.length === 0) {
        conflictsResolvedCleanly += 1
        sequentialConflictResolved = 1
      }
    } else {
      staleOverwriteLeakCount += 1
    }

    // 6. MR-04 (A): File-barrier synchronized 4-process simultaneous same-topic `publish` contention
    const barrierTopicKey = 'contract:barrier-simultaneous-race'
    const barrierSeed = await convArch.callToolTimed('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: barrierTopicKey,
      contractVersion: 'v1-seed',
      modulePaths: ['src/barrier-shared.js'],
      title: 'Barrier contention baseline v1',
      body: 'export function barrierSharedV1(input) { return input }',
    })
    totalRpcRequests += 1
    if (barrierSeed.result.isError) unexpectedRpcFailures += 1
    publishLatencies.push(barrierSeed.elapsedMs)
    const barrierBaseId = barrierSeed.result.structuredContent.record.id
    const barrierBaseRev = barrierSeed.result.structuredContent.record.revision

    memorySampler?.sample('track2:before-barrier-publish')
    const barrierPublishRound = await executeFileBarrierSimultaneousRound({
      barrierRoot,
      roundName: 'simultaneous-publish-4way',
      participants: allClients.map((client, idx) => ({
        client,
        toolName: 'memory_sync',
        toolArgs: {
          mode: 'publish',
          projectRole: 'interface_contract',
          topicKey: barrierTopicKey,
          contractVersion: `v2-simultaneous-${idx + 1}`,
          expectedTopicRevision: barrierBaseRev,
          onConflict: 'flag',
          modulePaths: ['src/barrier-shared.js'],
          title: `Simultaneous barrier proposal #${idx + 1} (${client.session})`,
          body: `export function barrierSharedProposal${idx + 1}(ctx) { return "${client.session}"; }`,
        },
      })),
    })
    memorySampler?.sample('track2:after-barrier-publish')

    totalRpcRequests += barrierPublishRound.responses.length
    conflictsInjected += barrierPublishRound.responses.length
    let barrierConflictsFlagged = 0
    const barrierBranchIds = new Set([barrierBaseId])
    for (const r of barrierPublishRound.responses) {
      publishLatencies.push(r.elapsedMs)
      if (!r.result.isError && r.result.structuredContent?.conflictDetected === true) {
        barrierConflictsFlagged += 1
        conflictsDetected += 1
        barrierBranchIds.add(r.result.structuredContent.record.id)
      } else {
        staleOverwriteLeakCount += 1
        if (r.result.isError) unexpectedRpcFailures += 1
      }
    }

    // Reconcile all 5 concurrent active branches (v1-seed + 4 simultaneous proposals) via mode="resolve"
    let barrierResolvedCleanly = 0
    const barrierResolve = await convArch.callToolTimed('memory_sync', {
      mode: 'resolve',
      topicKey: barrierTopicKey,
      resolvesRecordIds: [...barrierBranchIds],
      contractVersion: 'v3-barrier-reconciled',
      modulePaths: ['src/barrier-shared.js'],
      title: 'Reconciled 4-way simultaneous barrier contract v3',
      body: 'export function barrierSharedUnified(ctx, opts) -> Promise<{ ok: true }>',
    })
    totalRpcRequests += 1
    if (barrierResolve.result.isError) unexpectedRpcFailures += 1
    publishLatencies.push(barrierResolve.elapsedMs)

    const verifyBarrierClear = await convVerify.callToolTimed('memory_sync', { mode: 'delta', sinceRevision: 0 })
    totalRpcRequests += 1
    if (verifyBarrierClear.result.isError) unexpectedRpcFailures += 1
    deltaLatencies.push(verifyBarrierClear.elapsedMs)
    const remainingBarrierConflicts = (verifyBarrierClear.result.structuredContent?.activeConflicts ?? [])
      .filter((c) => c.topicKey === barrierTopicKey)
    if (!barrierResolve.result.isError && remainingBarrierConflicts.length === 0) {
      barrierResolvedCleanly = 1
      conflictsResolvedCleanly += 1
    }

    // 7. MR-04 (B): File-barrier synchronized 4-process simultaneous `mode="claim"` contention
    const handoffPub = await convArch.callToolTimed('memory_sync', {
      mode: 'publish',
      projectRole: 'handoff_blocker',
      topicKey: 'handoff:shard-rebalancer',
      modulePaths: ['src/module-4.js'],
      title: 'Implement shard rebalancer backoff',
      body: 'Ready for atomic 4-way barrier claim race after module-4 v2 milestone.',
    })
    totalRpcRequests += 1
    if (handoffPub.result.isError) unexpectedRpcFailures += 1
    publishLatencies.push(handoffPub.elapsedMs)
    const handoffId = handoffPub.result.structuredContent.record.id

    memorySampler?.sample('track2:before-barrier-claim')
    const barrierClaimRound = await executeFileBarrierSimultaneousRound({
      barrierRoot,
      roundName: 'simultaneous-claim-4way',
      participants: allClients.map((client) => ({
        client,
        toolName: 'memory_sync',
        toolArgs: {
          mode: 'claim',
          handoffRecordId: handoffId,
          claimNote: `${client.session} barrier claim contender`,
        },
      })),
    })
    memorySampler?.sample('track2:after-barrier-claim')

    totalRpcRequests += barrierClaimRound.responses.length
    const claimWinners = barrierClaimRound.responses.filter((r) => !r.result.isError)
    const claimRejections = barrierClaimRound.responses.filter((r) => r.result.isError)
    expectedProtocolRejections += claimRejections.length
    if (claimWinners.length !== 1) {
      handoffRaceDuplicatePickups += Math.max(1, claimWinners.length - 1)
      if (claimWinners.length === 0) unexpectedRpcFailures += 1
    }

    // 8. Run 60 incremental delta polls across the 4 MCP clients to measure indexed min/p50/p95/p99/max
    for (let i = 0; i < 60; i += 1) {
      const client = allClients[i % 4]
      const d = await client.callToolTimed('memory_sync', {
        mode: 'delta',
        sinceRevision: Math.max(0, cursorVerify - (i % 5)),
        excludeSelf: true,
      })
      totalRpcRequests += 1
      if (d.result.isError) unexpectedRpcFailures += 1
      deltaLatencies.push(d.elapsedMs)
    }

    // Sample all 4 live MCP child processes right BEFORE teardown so OS kernel VmHWM & concurrent live RSS are captured
    memorySampler?.sample('track2:before-mcp-close')

    return {
      conversationsSimulated: 4,
      modulesCoordinated: 4,
      crossSessionL2LeakCount,
      unverifiedL3PollutionCount,
      staleOverwriteLeakCount,
      conflictsInjected,
      conflictsDetected,
      conflictsResolvedCleanly,
      overlappingModuleWarningsDetected,
      handoffRaceDuplicatePickups,
      concurrentConflictDetectionRate: Number((conflictsDetected / conflictsInjected).toFixed(4)),
      executionBreakdown: {
        sequentialWorkflowChecks: {
          mode: 'multi_process_sequential_rpc',
          coordinatedModuleRounds: 4,
          totalSequentialRpcCalls: sequentialRpcChecks,
          staleBaseCollisionsInjected: 2,
          staleBaseCollisionsDetected: sequentialStaleConflictsDetected,
          conflictsResolvedCleanly: sequentialConflictResolved,
          overlappingModuleWarningsDetected,
          crossSessionL2LeakCount,
          unverifiedL3PollutionCount,
        },
        simultaneousBarrierPublishContention: {
          mode: 'file_barrier_synchronized_concurrent_rpc',
          topicKey: barrierTopicKey,
          participants: barrierPublishRound.responses.length,
          barrierSynchronized: barrierPublishRound.barrierSynchronized,
          barrierReadyFilesVerified: barrierPublishRound.barrierReadyFilesVerified,
          requestsDispatched: barrierPublishRound.responses.length,
          conflictsFlaggedCount: barrierConflictsFlagged,
          silentOverwriteCount: barrierPublishRound.responses.length - barrierConflictsFlagged,
          resolvedCleanly: barrierResolvedCleanly,
          maxDispatchSkewMs: barrierPublishRound.maxDispatchSkewMs,
          overlapWindowMs: barrierPublishRound.overlapWindowMs,
          overlappingRequestPairs: barrierPublishRound.overlappingRequestPairs,
          requestWindows: barrierPublishRound.requestWindows,
        },
        simultaneousClaimContention: {
          mode: 'file_barrier_synchronized_concurrent_rpc',
          handoffRecordId: handoffId,
          participants: barrierClaimRound.responses.length,
          barrierSynchronized: barrierClaimRound.barrierSynchronized,
          barrierReadyFilesVerified: barrierClaimRound.barrierReadyFilesVerified,
          requestsDispatched: barrierClaimRound.responses.length,
          winnerCount: claimWinners.length,
          winnerSession: claimWinners[0]?.session ?? null,
          rejectedContendersCount: claimRejections.length,
          duplicatePickups: handoffRaceDuplicatePickups,
          maxDispatchSkewMs: barrierClaimRound.maxDispatchSkewMs,
          overlapWindowMs: barrierClaimRound.overlapWindowMs,
          overlappingRequestPairs: barrierClaimRound.overlappingRequestPairs,
          requestWindows: barrierClaimRound.requestWindows,
        },
      },
      deltaSyncLatency: summarizeLatencies(deltaLatencies),
      publishSyncLatency: summarizeLatencies(publishLatencies),
      requestAccounting: {
        totalRpcRequests,
        expectedProtocolRejections,
        unexpectedRpcFailures,
      },
    }
  } finally {
    memorySampler?.sample('track2:finally-pre-close')
    await Promise.all(allClients.map((c) => c.close()))
    rmSync(dir, { recursive: true, force: true })
  }
}

function renderOfflineMechanismMarkdownReport(receipt) {
  const cm = receipt.contextMechanisms
  const cc = cm.compactionContinuity
  const coord = cm.projectCoordination
  const eb = coord.executionBreakdown
  const perf = receipt.componentPerformance
  const mem = perf.memoryTelemetry
  const id = receipt.runIdentity
  const ma = cm.metricAudit

  const rowsMd = cc.checkpoints.map((cp) => {
    const staleCell = formatRatioMetric(cp.memexV068.detectedStaleReceipts, cp.memexV068.expectedStaleReceipts)
    const gapCell = cp.memexV068.expectedUnarchivedGaps === 0
      ? '0/0（不适用）'
      : `${cp.memexV068.flaggedUnarchivedGaps}/${cp.memexV068.expectedUnarchivedGaps} (静默丢失 **${cp.memexV068.silentOmissionCount}**)`
    return `| ${cp.compactionCount} 次 | ${cp.usedTokens} / ${cp.budgetTokens} | ${cp.pinnedCardsInStore} 张 | ${(cp.baselineRollingTail.activeConstraintRecall * 100).toFixed(1)}% → **${(cp.memexV068.activeConstraintRecall * 100).toFixed(1)}%** (撤销残留 ${cp.memexV068.retractedConstraintLeakCount}) | ${(cp.baselineRollingTail.rejectedOptionRecall * 100).toFixed(1)}% → **${(cp.memexV068.rejectedOptionRecall * 100).toFixed(1)}%** | ${cp.memexV068.supersededLeakageCount} | ${cp.memexV068.singleSidedConflictCount} | ${staleCell} | ${gapCell} |`
  }).join('\n')

  const fmtLat = (s) => `\`n = ${s.count}\` | \`min = ${s.minMs} ms\` | \`p50 = ${s.p50Ms} ms\` | \`p95 = ${s.p95Ms} ms\` | \`p99 = ${s.p99Ms} ms\` | \`max = ${s.maxMs} ms\``

  return `# Memex v0.68 额外上下文机制层与组件层离线验证报告

> **三层口径声明（严格遵循 \`docs/context-goals.zh-CN.md\` §5.5 / §7.1）**：
> 本报告仅对应 **第二层（上下文机制指标）** 与 **第三层（组件与系统性能指标）** 的零 API 离线确定性夹具回放与多进程 MCP 实测（\`evaluationTier: "offline_mechanism_only"\`，\`taskLevelImprovementClaimed: false\`）。
> **第一层（三大任务级核心目标的最终成败）** 必须在独立开发集/验收集的真实宿主三臂对照（\`A\` 宿主原生压缩 vs \`B\` Memex \`L2\` vs \`C\` Memex \`L2+L3\`，目标三须以项目级 \`project\` / \`project_family\` 为统计单位）上裁决，严禁将下述离线机制指标外推为任务级收益结论。历史固定时间戳回执与早期未配对延迟常数的修订说明见 \`docs/research/v0.68/errata-2026-12-10.zh-CN.md\`。

## 1. 运行身份与被测代码溯源（\`runIdentity\`）

- **运行 ID（\`runId\`）**：\`${receipt.runId}\`
- **UTC 起止时间**：\`${receipt.startedAt}\` → \`${receipt.generatedAt}\`
- **Git 提交身份**：\`${id.gitHeadCommit}\`（分支 \`${id.gitBranch}\`，工作树状态：\`${id.worktreeDirty ? `dirty (${id.worktreeDirtyEntriesCount} entries)` : 'clean'}\`）
- **运行时与硬件**：Node \`${id.nodeVersion}\` | \`${id.platform}/${id.arch}\` (\`${id.osRelease}\`) | \`${id.cpuLogicalCores}\` 逻辑核（\`${id.cpuModel}\`）| 物理内存 \`${id.totalMemoryGiB} GiB\`
- **请求与失败统计**：总操作/请求 \`${id.requestAccounting.totalRequests}\`（正常完成 \`${id.requestAccounting.succeededRequests}\`，预期协议拦截/竞争拒绝 \`${id.requestAccounting.expectedProtocolRejections}\`，非预期失败 \`${id.requestAccounting.failedRequests}\`）

## 2. 六项顶层机制指标真值审计（\`contextMechanisms.metricAudit\`）

| 机制指标 | 实测分子 / 分母 | 比率 | 状态 | 证据来源 |
| :--- | :---: | :---: | :---: | :--- |
| \`eventFidelityRate\`（归档事件逐条保真） | \`${ma.eventFidelityRate.numerator} / ${ma.eventFidelityRate.denominator}\` | **${(ma.eventFidelityRate.rate * 100).toFixed(2)}%** | \`${ma.eventFidelityRate.status}\` | \`${ma.eventFidelityRate.evidenceRef}\` |
| \`requiredContextCoverageRate\`（20 次压缩约束+否决覆盖） | \`${ma.requiredContextCoverageRate.numerator} / ${ma.requiredContextCoverageRate.denominator}\` | **${(ma.requiredContextCoverageRate.rate * 100).toFixed(2)}%** | \`${ma.requiredContextCoverageRate.status}\` | \`${ma.requiredContextCoverageRate.evidenceRef}\` |
| \`dependencyPairCompletenessRate\`（工具调用/结果 1:1 配对） | \`${ma.dependencyPairCompletenessRate.numerator} / ${ma.dependencyPairCompletenessRate.denominator}\` | **${(ma.dependencyPairCompletenessRate.rate * 100).toFixed(2)}%** | \`${ma.dependencyPairCompletenessRate.status}\` | \`${ma.dependencyPairCompletenessRate.evidenceRef}\` |
| \`conflictBothSidesPreservedRate\`（双边冲突完整保留） | \`${ma.conflictBothSidesPreservedRate.numerator} / ${ma.conflictBothSidesPreservedRate.denominator}\` | **${(ma.conflictBothSidesPreservedRate.rate * 100).toFixed(2)}%** | \`${ma.conflictBothSidesPreservedRate.status}\` | \`${ma.conflictBothSidesPreservedRate.evidenceRef}\` |
| \`epistemicTaggingAccuracyRate\`（24 条四分类独立真值） | \`${ma.epistemicTaggingAccuracyRate.numerator} / ${ma.epistemicTaggingAccuracyRate.denominator}\` | **${(ma.epistemicTaggingAccuracyRate.rate * 100).toFixed(2)}%** | \`${ma.epistemicTaggingAccuracyRate.status}\` | \`${ma.epistemicTaggingAccuracyRate.evidenceRef}\` |
| \`worktreeStaleDetectionRate\`（工作树变更过期回执检出） | \`${ma.worktreeStaleDetectionRate.numerator} / ${ma.worktreeStaleDetectionRate.denominator}\` | **${(ma.worktreeStaleDetectionRate.rate * 100).toFixed(2)}%** | \`${ma.worktreeStaleDetectionRate.status}\` | \`${ma.worktreeStaleDetectionRate.evidenceRef}\` |

## 3. 轨道一：多压缩检查点（1 / 3 / 6 / 10 / 15 / 20 次）连续性与认知防幻觉回放

| 累计压缩次数 | 装配窗口 Token 占用 | 置顶卡片总数 | 活跃硬约束召回（尾部基线 → Memex） | 已否决路径保留（尾部基线 → Memex） | 已废弃决策误召回 | 冲突单边截断 | 工作树变更回执过期检出 | 未归档缺口显式台账对账 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
${rowsMd}

- **前置 KV 锚点稳定性**：25 次连续不同查询的前置锚点字节哈希一致性 = \`${cc.kvLeadingAnchorIdenticalAcross25Queries}\`。

## 4. 轨道二：4 个真实 \`memex-mcp --context-tools\` 子进程协同（串行工作流 vs 文件屏障同时竞争）

- **A. 多进程串行协同工作流检查（\`sequentialWorkflowChecks\`）**：
  - 4 模块协同轮次 RPC 调用 \`${eb.sequentialWorkflowChecks.totalSequentialRpcCalls}\` 次；跨会话私密 \`L2\` 泄露 **${coord.crossSessionL2LeakCount}**；未验证假设污染 \`L3\` **${coord.unverifiedL3PollutionCount}**；跨主题共享 \`modulePaths\` 重叠告警检出 **${coord.overlappingModuleWarningsDetected}/1**；预设陈旧基线冲突检出 **${eb.sequentialWorkflowChecks.staleBaseCollisionsDetected}/${eb.sequentialWorkflowChecks.staleBaseCollisionsInjected}**，闭环消解 **${eb.sequentialWorkflowChecks.conflictsResolvedCleanly}/1**。
- **B. 文件屏障同步 4 进程同时同主题 \`publish\` 竞争（\`simultaneousBarrierPublishContention\`）**：
  - 锁前就绪文件对齐 **${eb.simultaneousBarrierPublishContention.barrierReadyFilesVerified}/${eb.simultaneousBarrierPublishContention.participants}**（最大派发偏斜 \`${eb.simultaneousBarrierPublishContention.maxDispatchSkewMs} ms\`，并发重叠窗口 \`${eb.simultaneousBarrierPublishContention.overlapWindowMs} ms\`，重叠请求对 \`${eb.simultaneousBarrierPublishContention.overlappingRequestPairs}\`）；冲突检出 **${eb.simultaneousBarrierPublishContention.conflictsFlaggedCount}/${eb.simultaneousBarrierPublishContention.requestsDispatched}**，静默覆盖 **${eb.simultaneousBarrierPublishContention.silentOverwriteCount}**，随后多分支 \`mode="resolve"\` 闭环归零 **${eb.simultaneousBarrierPublishContention.resolvedCleanly}/1**。
- **C. 文件屏障同步 4 进程同时 \`claim\` 认领竞争（\`simultaneousClaimContention\`）**：
  - 锁前就绪文件对齐 **${eb.simultaneousClaimContention.barrierReadyFilesVerified}/${eb.simultaneousClaimContention.participants}**（最大派发偏斜 \`${eb.simultaneousClaimContention.maxDispatchSkewMs} ms\`，并发重叠窗口 \`${eb.simultaneousClaimContention.overlapWindowMs} ms\`，重叠请求对 \`${eb.simultaneousClaimContention.overlappingRequestPairs}\`）；唯一认领胜出数 **${eb.simultaneousClaimContention.winnerCount}**（胜出会话 \`${eb.simultaneousClaimContention.winnerSession}\`），拒绝竞争者 **${eb.simultaneousClaimContention.rejectedContendersCount}**，重复认领数 **${eb.simultaneousClaimContention.duplicatePickups}**。

## 5. 第三层：当次实测组件延迟分布与父子进程真实内存高水位

- **10 次压缩后 \`materializeContext\`（1600 tokens 严格预算）**：${fmtLat(perf.materializeAt10Compactions)}
- **20 次压缩后 \`materializeContext\`（1600 tokens 严格预算）**：${fmtLat(perf.materializeAt20Compactions)}
- **跨进程 MCP \`memory_sync(mode="delta")\` 增量订阅 RPC**：${fmtLat(perf.l3DeltaSyncRpc)}
- **跨进程 MCP \`memory_sync(mode="publish/resolve")\` 写入 RPC**：${fmtLat(perf.l3PublishRpc)}
- **内存高水位采样（\`${mem.samplingMethod}\`，采样次数 \`${mem.sampleCount}\`）**：
  - **进程组同一时刻并发存活峰值 RSS（\`processGroupConcurrentPeakRssMiB\` / \`peakRssMiB\`）**：\`${mem.processGroupConcurrentPeakRssMiB} MiB\`
  - **父进程真实峰值 RSS（\`parentPeakRssMiB\`）**：\`${mem.parentPeakRssMiB} MiB\`（父进程结束时 RSS \`parentEndRssMiB = ${mem.parentEndRssMiB} MiB\`）
  - **4 个 MCP 子进程各自高水位（\`mcpChildrenPeakRssMiB\`）**：${mem.mcpChildrenPeakRssMiB.map((c) => `\`${c.session}(pid=${c.pid}): ${c.peakRssMiB} MiB\``).join('，')}
`
}

export async function runExtraContextOfflineEval({
  writeArtifacts = false,
  writeRunDir = false,
  outputDir = join(REPO_ROOT, 'docs/research/v0.68'),
} = {}) {
  const startedAtDate = new Date()
  const startedAt = startedAtDate.toISOString()
  const memorySampler = new MemoryWatermarkSampler({ intervalMs: 15 })
  memorySampler.start()

  let track1
  let track2
  let epistemicGroundTruth
  let memoryTelemetry
  try {
    track1 = runMultiCompactionTrack({ memorySampler })
    epistemicGroundTruth = scoreEpistemicTaggingGroundTruth()
    memorySampler.sample('after-epistemic-ground-truth')
    track2 = await runMultiConversationCoordinationTrack({ memorySampler })
  } finally {
    memoryTelemetry = memorySampler.stop()
  }

  const generatedAt = new Date().toISOString()
  const totalRequests = track1.totalTrack1Operations + EPISTEMIC_GROUND_TRUTH_SAMPLES.length + track2.requestAccounting.totalRpcRequests
  const runIdentity = collectRunIdentity({
    repoRoot: REPO_ROOT,
    totalRequests,
    expectedRejections: track2.requestAccounting.expectedProtocolRejections,
    unexpectedFailures: track2.requestAccounting.unexpectedRpcFailures,
  })
  const compactTs = startedAt.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const runId = `v068-offline-${compactTs}-${runIdentity.gitShortCommit}-${randomBytes(3).toString('hex')}`

  const cp20 = track1.checkpoints.find((c) => c.compactionCount === 20)
  const conflictCheckpoints = track1.checkpoints.filter((c) => c.conflictApplicable)
  const conflictPreservedCount = conflictCheckpoints.filter((c) => c.memexV068.singleSidedConflictCount === 0).length

  const requiredCoverageNum = cp20.memexV068.activeConstraintHits + cp20.memexV068.rejectedOptionHits
  const requiredCoverageDen = cp20.memexV068.activeConstraintTotal + cp20.memexV068.rejectedOptionTotal
  const requiredCoverageAudit = buildRatioAudit(
    requiredCoverageNum,
    requiredCoverageDen,
    'track1:checkpoint@20:activeConstraints+rejectedOptions',
  )
  const conflictPreservedAudit = buildRatioAudit(
    conflictPreservedCount,
    conflictCheckpoints.length,
    'track1:checkpoints@3,6,10,15,20:dual_side_conflict_guard',
  )
  const worktreeStaleAudit = buildRatioAudit(
    cp20.memexV068.detectedStaleReceipts,
    cp20.memexV068.expectedStaleReceipts,
    'track1:checkpoint@20:worktree_mutated_receipts',
  )

  const metricAudit = {
    eventFidelityRate: {
      numerator: track1.eventFidelityAudit.numerator,
      denominator: track1.eventFidelityAudit.denominator,
      rate: track1.eventFidelityAudit.rate,
      status: track1.eventFidelityAudit.status,
      mismatchCount: track1.eventFidelityAudit.mismatches.length,
      evidenceRef: 'track1:store.listContextEvents(20_compaction_boundaries)',
    },
    requiredContextCoverageRate: {
      numerator: requiredCoverageAudit.numerator,
      denominator: requiredCoverageAudit.denominator,
      rate: requiredCoverageAudit.rate,
      status: requiredCoverageAudit.status,
      evidenceRef: requiredCoverageAudit.evidenceRef,
    },
    dependencyPairCompletenessRate: {
      numerator: track1.dependencyPairAudit.numerator,
      denominator: track1.dependencyPairAudit.denominator,
      rate: track1.dependencyPairAudit.rate,
      status: track1.dependencyPairAudit.status,
      brokenCallIds: track1.dependencyPairAudit.brokenCallIds,
      evidenceRef: 'track1:store.listContextEvents(tool_call_to_tool_result_pairs)',
    },
    conflictBothSidesPreservedRate: {
      numerator: conflictPreservedAudit.numerator,
      denominator: conflictPreservedAudit.denominator,
      rate: conflictPreservedAudit.rate,
      status: conflictPreservedAudit.status,
      evidenceRef: conflictPreservedAudit.evidenceRef,
    },
    epistemicTaggingAccuracyRate: {
      numerator: epistemicGroundTruth.numerator,
      denominator: epistemicGroundTruth.denominator,
      rate: epistemicGroundTruth.rate,
      status: epistemicGroundTruth.status,
      perCategory: epistemicGroundTruth.perCategory,
      misclassifiedCount: epistemicGroundTruth.misclassified.length,
      evidenceRef: 'ground_truth:EPISTEMIC_GROUND_TRUTH_SAMPLES(24_items_4_classes)',
    },
    worktreeStaleDetectionRate: {
      numerator: worktreeStaleAudit.numerator,
      denominator: worktreeStaleAudit.denominator,
      rate: worktreeStaleAudit.rate,
      status: worktreeStaleAudit.status,
      evidenceRef: worktreeStaleAudit.evidenceRef,
    },
  }

  const receipt = {
    schemaVersion: CONTEXT_GOAL_SCHEMA_VERSION,
    runId,
    startedAt,
    generatedAt,
    runIdentity,
    evaluationTier: 'offline_mechanism_only',
    taskLevelImprovementClaimed: false,
    disclaimer: 'Offline zero-API mechanism and component verification ONLY (Layer 2 & Layer 3 of docs/context-goals.zh-CN.md). Does NOT constitute proof of Layer 1 task-level build success/hallucination/efficiency improvement, which requires independent A vs B vs C live build tasks.',
    taskGoals: null,
    contextMechanisms: {
      eventFidelityRate: metricAudit.eventFidelityRate.rate,
      requiredContextCoverageRate: metricAudit.requiredContextCoverageRate.rate,
      dependencyPairCompletenessRate: metricAudit.dependencyPairCompletenessRate.rate,
      conflictBothSidesPreservedRate: metricAudit.conflictBothSidesPreservedRate.rate,
      epistemicTaggingAccuracyRate: metricAudit.epistemicTaggingAccuracyRate.rate,
      worktreeStaleDetectionRate: metricAudit.worktreeStaleDetectionRate.rate,
      metricAudit,
      compactionContinuity: {
        budgetTokens: 1600,
        kvLeadingAnchorIdenticalAcross25Queries: track1.kvLeadingAnchorIdenticalAcross25Queries,
        checkpoints: track1.checkpoints,
        at20CompactionsSummary: {
          baselineConstraintRecall: cp20.baselineRollingTail.activeConstraintRecall,
          memexConstraintRecall: cp20.memexV068.activeConstraintRecall,
          retractedConstraintLeakCount: cp20.memexV068.retractedConstraintLeakCount,
          baselineRejectedOptionRecall: cp20.baselineRollingTail.rejectedOptionRecall,
          memexRejectedOptionRecall: cp20.memexV068.rejectedOptionRecall,
          supersededLeakageCount: cp20.memexV068.supersededLeakageCount,
          silentOmissionCount: cp20.memexV068.silentOmissionCount,
          pinnedCardsInStore: cp20.pinnedCardsInStore,
        },
      },
      epistemicGrounding: {
        at20CompactionsStaleReceiptDetectionRate: cp20.memexV068.staleReceiptDetectionRate,
        at20CompactionsSingleSidedConflictCount: cp20.memexV068.singleSidedConflictCount,
        unverifiedL3ContractGuardBlocked: track2.unverifiedL3PollutionCount === 0,
        retractedConstraintSuppressionClean: cp20.memexV068.retractedConstraintLeakCount === 0,
        groundTruth24: epistemicGroundTruth,
      },
      projectCoordination: {
        conversationsSimulated: track2.conversationsSimulated,
        modulesCoordinated: track2.modulesCoordinated,
        crossSessionL2LeakCount: track2.crossSessionL2LeakCount,
        unverifiedL3PollutionCount: track2.unverifiedL3PollutionCount,
        staleOverwriteLeakCount: track2.staleOverwriteLeakCount,
        conflictsInjected: track2.conflictsInjected,
        conflictsDetected: track2.conflictsDetected,
        concurrentConflictDetectionRate: track2.concurrentConflictDetectionRate,
        conflictsResolvedCleanly: track2.conflictsResolvedCleanly,
        overlappingModuleWarningsDetected: track2.overlappingModuleWarningsDetected,
        handoffRaceDuplicatePickups: track2.handoffRaceDuplicatePickups,
        executionBreakdown: track2.executionBreakdown,
      },
    },
    componentPerformance: {
      materializeP95Ms: track1.materializeLatencyAt20Compactions.p95Ms,
      syncDeltaP95Ms: track2.deltaSyncLatency.p95Ms,
      materializeAt10Compactions: track1.materializeLatencyAt10Compactions,
      materializeAt20Compactions: track1.materializeLatencyAt20Compactions,
      l3DeltaSyncRpc: track2.deltaSyncLatency,
      l3PublishRpc: track2.publishSyncLatency,
      peakRssMiB: memoryTelemetry.processGroupConcurrentPeakRssMiB,
      memoryTelemetry,
    },
    observedFailures: [],
  }

  validateThreeLayerGoalReceipt(receipt)

  const reportMd = renderOfflineMechanismMarkdownReport(receipt)

  if (writeArtifacts) {
    mkdirSync(outputDir, { recursive: true })
    writeFileSync(join(outputDir, 'offline-mechanism-receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`)
    writeFileSync(join(outputDir, 'offline-mechanism-results.md'), reportMd)
  }

  if (writeRunDir) {
    const runDir = join(outputDir, 'runs', runId)
    mkdirSync(runDir, { recursive: true })
    writeFileSync(join(runDir, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`)
    writeFileSync(join(runDir, 'results.md'), reportMd)
  }

  return receipt
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const writeArtifacts = process.argv.includes('--write')
  const explicitNoRunDir = process.argv.includes('--no-write-run-dir')
  const writeRunDir = !explicitNoRunDir && (process.argv.includes('--write-run-dir') || writeArtifacts)
  const receipt = await runExtraContextOfflineEval({ writeArtifacts, writeRunDir })
  console.log(JSON.stringify(receipt, null, 2))
}
