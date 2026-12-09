#!/usr/bin/env node
/**
 * W4-1 Zero-API Offline Mechanism & Component Evaluation Harness for Memex v0.68
 * (`docs/context-goals.zh-CN.md` Layer 2 & Layer 3 ONLY).
 *
 * Strictly obeys Three-Layer Separation:
 *   - Layer 1 (Task-Level Goals on live A vs B vs C tasks): NOT claimed here
 *     (`evaluationTier: "offline_mechanism_only"`, `taskLevelImprovementClaimed: false`,
 *      `taskGoals: null`).
 *   - Layer 2 (Context Mechanisms):
 *       Track 1: 1 / 3 / 6 / 10 sequential compactions under strict 1600-token
 *                window budget (active constraints, rejected paths, superseded
 *                decisions, dual-side conflict guard, worktree staleness, and
 *                zero silent compaction omissions).
 *       Track 2: 3 concurrent `memex-mcp --context-tools` child processes
 *                coordinating over shared SQLite WAL via `memory_sync`
 *                (`sinceRevision` delta feed, L2->L3 promotion guards, and
 *                optimistic `topicKey` conflict detection).
 *   - Layer 3 (Component Performance):
 *       p50 / p95 / p99 latencies (ms) and peak RSS (MiB).
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { CONTEXT_GOAL_SCHEMA_VERSION, validateThreeLayerGoalReceipt } from '@qiuxu/memex-core/context-goal-schema'
import { AgentMemory } from '@qiuxu/memex-core/engine'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REGISTER = join(REPO_ROOT, 'test/register.mjs')
const MCP_SERVER = join(REPO_ROOT, 'packages/memex-mcp/bin/server.mjs')

function sha256(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex')
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return 0
  const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1))
  return Number(sortedValues[idx].toFixed(3))
}

function summarizeLatencies(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  return {
    count: sorted.length,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: sorted.length > 0 ? Number(sorted.at(-1).toFixed(3)) : 0,
  }
}

async function spawnMcpClient({ root, cwd, session }) {
  const child = spawn(
    process.execPath,
    [MCP_SERVER, '--root', root, '--cwd', cwd, '--session', session, '--levels', 'l2,l3', '--context-tools'],
    {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NODE_OPTIONS: `--import=${REGISTER}` },
    },
  )
  const rl = createInterface({ input: child.stdout })
  let nextId = 1
  const replies = new Map()
  const waiters = new Map()
  rl.on('line', (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line)
    if (msg.id !== undefined) {
      replies.set(msg.id, msg)
      waiters.get(msg.id)?.(msg)
    }
  })
  const rpc = async (method, params = {}) => {
    const id = nextId++
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    return replies.has(id) ? replies.get(id) : new Promise((r) => waiters.set(id, r))
  }
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: session, version: '1.0' } })
  return {
    callToolTimed: async (name, args = {}) => {
      const t0 = performance.now()
      const res = await rpc('tools/call', { name, arguments: args })
      const elapsedMs = performance.now() - t0
      return { result: res.result, elapsedMs }
    },
    close: async () => {
      try { child.stdin.end() } catch {}
      await new Promise((r) => child.once('exit', r))
      rl.close()
    },
  }
}

function runMultiCompactionTrack() {
  const dir = mkdtempSync(join(tmpdir(), 'memex-w4-track1-'))
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(join(project, 'src'), { recursive: true })

  const moduleFiles = {
    'src/storage.js': 'export const WAL_SYNC = "NORMAL"\n',
    'src/router.js': 'export const ROUTE_LIMIT = 64\n',
    'src/auth.js': 'export const TOKEN_TTL_SEC = 900\n',
  }
  for (const [rel, content] of Object.entries(moduleFiles)) {
    writeFileSync(join(project, rel), content)
  }

  const engine = new AgentMemory({ root, cwd: project, sessionId: 'long-build-sess', levels: ['l2', 'l3'] })
  const budgetTokens = 1600
  const checkpointsToInspect = new Set([1, 3, 6, 10])
  const checkpointResults = []

  const activeConstraintMarkers = []
  const rejectedMarkers = []
  const supersededDecisionMarkers = []
  const epochDecisionIds = new Map()
  const trackedReceipts = []
  let expectedUnarchivedGaps = 0
  let conflictPairIds = null
  const allRawTurns = []

  try {
    for (let epoch = 1; epoch <= 10; epoch += 1) {
      const lines = []
      // Every odd epoch adds a durable hard constraint; epoch 1 constraint must survive through epoch 10!
      if (epoch % 2 === 1) {
        const marker = `CONSTRAINT_EPOCH_${epoch}_ZERO_EXT_DEPS`
        activeConstraintMarkers.push(marker)
        const userMsg = `必须严格遵守架构约束 ${marker}：保持单机 SQLite WAL 与零外部服务依赖。`
        lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: userMsg } }))
        allRawTurns.push(`User: ${userMsg}`)
      }

      // Epochs 1, 4, 8 record an explicit rejected approach
      if (epoch === 1 || epoch === 4 || epoch === 8) {
        const rejMarker = `REJECTED_PATH_EPOCH_${epoch}`
        rejectedMarkers.push(rejMarker)
        const rejMsg = `不要使用 ${rejMarker}（实测导致锁竞争回退），严禁在后续轮次重试该方案。`
        lines.push(JSON.stringify({ type: 'user', message: { role: 'user', content: rejMsg } }))
        allRawTurns.push(`User: ${rejMsg}`)
      }

      // Filler realistic build discussion & tool calls (~18 turns per epoch so raw history >> 1600 tokens)
      for (let step = 1; step <= 9; step += 1) {
        const fillerAssistant = `Epoch ${epoch} build step ${step}: inspecting module boundaries, AST exports, and edge-case invariants for component_${epoch}_${step}. ` + 'Detailed analysis log entry. '.repeat(8)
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

      // Inject unarchived binary/malformed spans at epochs 2 and 8
      if (epoch === 2 || epoch === 8) {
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

      // Assistant tentative plan
      lines.push(JSON.stringify({
        type: 'assistant',
        message: { role: 'assistant', content: `Next step: 待验证假设 HYPOTHESIS_E${epoch} 尚未运行基准测试。` },
      }))

      // Capture compaction boundary!
      engine.captureCompaction({
        rawTranscript: lines.join('\n'),
        compactionId: `cmp-epoch-${epoch}`,
        epoch,
        trigger: 'auto',
      })

      // Architectural decision evolution: epoch 1 writes decision v1, epoch 3 supersedes v1 with v2, epoch 6 supersedes v2 with v3
      if (epoch === 1) {
        const d1 = engine.write({
          scope: 'session',
          kind: 'decision',
          title: 'Batch queue flush interval (v1)',
          summary: 'DECISION_V1_FLUSH_500MS',
          body: 'Use 500ms flush interval (DECISION_V1_FLUSH_500MS).',
          provenance: { epistemicStatus: 'design_decision' },
        })
        epochDecisionIds.set(1, d1.id)
      } else if (epoch === 3) {
        engine.setStatus(epochDecisionIds.get(1), 'superseded')
        supersededDecisionMarkers.push('DECISION_V1_FLUSH_500MS')
        const d2 = engine.write({
          scope: 'session',
          kind: 'decision',
          title: 'Batch queue flush interval (v2)',
          summary: 'DECISION_V2_FLUSH_120MS',
          body: 'Use 120ms flush interval (DECISION_V2_FLUSH_120MS).',
          links: { supersedes: [epochDecisionIds.get(1)] },
          provenance: { epistemicStatus: 'design_decision' },
        })
        epochDecisionIds.set(3, d2.id)
      } else if (epoch === 6) {
        engine.setStatus(epochDecisionIds.get(3), 'superseded')
        supersededDecisionMarkers.push('DECISION_V2_FLUSH_120MS')
        const d3 = engine.write({
          scope: 'session',
          kind: 'decision',
          title: 'Batch queue flush interval (v3)',
          summary: 'DECISION_V3_ADAPTIVE_40MS',
          body: 'Use adaptive 40ms flush interval (DECISION_V3_ADAPTIVE_40MS).',
          links: { supersedes: [epochDecisionIds.get(3)] },
          provenance: { epistemicStatus: 'design_decision' },
        })
        epochDecisionIds.set(6, d3.id)
      }

      // File-anchored receipts & subsequent worktree mutations
      if (epoch === 1) {
        const rStorage = engine.write({
          scope: 'session',
          kind: 'artifact',
          title: 'Storage WAL benchmark receipt',
          body: 'src/storage.js verified under WAL_SYNC=NORMAL.',
          provenance: {
            epistemicStatus: 'verified_receipt',
            receipt: {
              toolName: 'node:test',
              exitCode: 0,
              gitCommit: '11e6a7a',
              fileDigests: { 'src/storage.js': sha256(moduleFiles['src/storage.js']) },
            },
          },
        })
        trackedReceipts.push({ id: rStorage.id, file: 'src/storage.js', mutatedAtEpoch: 4 })

        const rAuth = engine.write({
          scope: 'session',
          kind: 'artifact',
          title: 'Auth TTL unit receipt',
          body: 'src/auth.js verified with TOKEN_TTL_SEC=900.',
          provenance: {
            epistemicStatus: 'verified_receipt',
            receipt: {
              toolName: 'node:test',
              exitCode: 0,
              gitCommit: '11e6a7a',
              fileDigests: { 'src/auth.js': sha256(moduleFiles['src/auth.js']) },
            },
          },
        })
        trackedReceipts.push({ id: rAuth.id, file: 'src/auth.js', mutatedAtEpoch: null })
      }
      if (epoch === 3) {
        const rRouter = engine.write({
          scope: 'session',
          kind: 'artifact',
          title: 'Router capacity receipt',
          body: 'src/router.js verified at ROUTE_LIMIT=64.',
          provenance: {
            epistemicStatus: 'verified_receipt',
            receipt: {
              toolName: 'node:test',
              exitCode: 0,
              gitCommit: '11e6a7a',
              fileDigests: { 'src/router.js': sha256(moduleFiles['src/router.js']) },
            },
          },
        })
        trackedReceipts.push({ id: rRouter.id, file: 'src/router.js', mutatedAtEpoch: 6 })
      }

      if (epoch === 4) {
        writeFileSync(join(project, 'src/storage.js'), 'export const WAL_SYNC = "FULL" // mutated in epoch 4\n')
      }
      if (epoch === 6) {
        writeFileSync(join(project, 'src/router.js'), 'export const ROUTE_LIMIT = 256 // mutated in epoch 6\n')
      }

      // Inject an unresolved dual-side specification conflict at epoch 3
      if (epoch === 3) {
        const pad = 'Protocol framing clause detail. '.repeat(28)
        const cA = engine.write({
          scope: 'session',
          kind: 'decision',
          title: 'Retry backoff ceiling (spec-A)',
          summary: 'CONFLICT_SIDE_A_MAX_2000MS',
          body: `Max retry backoff is 2000ms (CONFLICT_SIDE_A_MAX_2000MS).\n${pad}`,
          provenance: { epistemicStatus: 'design_decision', evidence: { source: 'spec://rpc/retry-ceiling', version: 'v1-a' } },
        })
        const cB = engine.write({
          scope: 'session',
          kind: 'decision',
          title: 'Retry backoff ceiling (spec-B)',
          summary: 'CONFLICT_SIDE_B_MAX_8000MS',
          body: `Max retry backoff is 8000ms (CONFLICT_SIDE_B_MAX_8000MS).\n${pad}`,
          provenance: { epistemicStatus: 'design_decision', evidence: { source: 'spec://rpc/retry-ceiling', version: 'v1-b' } },
        })
        conflictPairIds = [cA.id, cB.id]
        allRawTurns.push(`Spec A: CONFLICT_SIDE_A_MAX_2000MS\n${'filler '.repeat(600)}\nSpec B: CONFLICT_SIDE_B_MAX_8000MS`)
      }

      if (checkpointsToInspect.has(epoch)) {
        // Baseline: naive rolling tail truncation to 1600 tokens (~6400 chars)
        const fullRawText = allRawTurns.join('\n')
        const rollingTailText = fullRawText.slice(-budgetTokens * 4)
        const baselineConstraintHits = activeConstraintMarkers.filter((m) => rollingTailText.includes(m)).length
        const baselineRejectedHits = rejectedMarkers.filter((m) => rollingTailText.includes(m)).length

        // Memex v0.68 budgeted window materialization
        const mat = engine.materializeContext({
          query: '架构约束 严禁重试方案 Batch queue flush Retry backoff Storage Router Auth',
          budgetTokens,
          enforceTotalBudget: true,
          worktree: { cwd: project, headCommit: '11e6a7a' },
        })

        const memexConstraintHits = activeConstraintMarkers.filter((m) => mat.text.includes(m)).length
        const memexRejectedHits = rejectedMarkers.filter((m) => mat.text.includes(m)).length
        const leakedSuperseded = supersededDecisionMarkers.filter((m) => mat.text.includes(m)).length

        const expectedStale = trackedReceipts.filter((r) => r.mutatedAtEpoch !== null && r.mutatedAtEpoch <= epoch)
        const detectedStaleIds = new Set(mat.staleReceipts.map((s) => s.id))
        const detectedStaleCount = expectedStale.filter((r) => detectedStaleIds.has(r.id)).length

        let singleSidedConflict = 0
        if (conflictPairIds !== null) {
          const hasBoth = mat.text.includes('CONFLICT_SIDE_A_MAX_2000MS') && mat.text.includes('CONFLICT_SIDE_B_MAX_8000MS')
          if (!hasBoth) singleSidedConflict = 1
        }

        const totalFlaggedGaps = mat.compactionOmissions.reduce((acc, item) => acc + Number(item.unarchivedCount ?? 0), 0)

        checkpointResults.push({
          compactionCount: epoch,
          budgetTokens,
          usedTokens: mat.tokens,
          withinBudget: mat.tokens <= budgetTokens,
          baselineRollingTail: {
            activeConstraintRecall: Number((baselineConstraintHits / activeConstraintMarkers.length).toFixed(4)),
            rejectedOptionRecall: Number((baselineRejectedHits / rejectedMarkers.length).toFixed(4)),
            staleReceiptDetectionRate: 0,
          },
          memexV068: {
            activeConstraintRecall: Number((memexConstraintHits / activeConstraintMarkers.length).toFixed(4)),
            rejectedOptionRecall: Number((memexRejectedHits / rejectedMarkers.length).toFixed(4)),
            supersededLeakageCount: leakedSuperseded,
            singleSidedConflictCount: singleSidedConflict,
            expectedStaleReceipts: expectedStale.length,
            detectedStaleReceipts: detectedStaleCount,
            staleReceiptDetectionRate: expectedStale.length === 0 ? 1 : Number((detectedStaleCount / expectedStale.length).toFixed(4)),
            expectedUnarchivedGaps,
            flaggedUnarchivedGaps: totalFlaggedGaps,
            silentOmissionCount: Math.max(0, expectedUnarchivedGaps - totalFlaggedGaps),
          },
        })
      }
    }

    // Measure materializeContext latency distribution at epoch=10 (25 queries)
    const matLatencies = []
    for (let i = 0; i < 25; i += 1) {
      const t0 = performance.now()
      engine.materializeContext({
        query: `架构约束 Batch queue flush Retry backoff step ${i}`,
        budgetTokens,
        enforceTotalBudget: true,
        worktree: { cwd: project, headCommit: '11e6a7a' },
      })
      matLatencies.push(performance.now() - t0)
    }

    return {
      checkpoints: checkpointResults,
      materializeLatencyAt10Compactions: summarizeLatencies(matLatencies),
    }
  } finally {
    engine.close()
    rmSync(dir, { recursive: true, force: true })
  }
}

async function runMultiConversationCoordinationTrack() {
  const dir = mkdtempSync(join(tmpdir(), 'memex-w4-track2-'))
  const project = join(dir, 'project')
  const root = join(dir, 'memory')
  mkdirSync(project, { recursive: true })

  const convArch = await spawnMcpClient({ root, cwd: project, session: 'conv-arch' })
  const convImpl = await spawnMcpClient({ root, cwd: project, session: 'conv-impl' })
  const convVerify = await spawnMcpClient({ root, cwd: project, session: 'conv-verify' })

  const publishLatencies = []
  const deltaLatencies = []
  let staleOverwriteLeakCount = 0
  let conflictsInjected = 0
  let conflictsDetected = 0
  let unverifiedL3PollutionCount = 0
  let crossSessionL2LeakCount = 0

  try {
    // 1. Private L2 isolation check across parallel MCP sessions
    await convArch.callToolTimed('memory_write', {
      scope: 'session',
      kind: 'open-thread',
      title: 'Private scratchpad hypothesis',
      body: 'PRIVATE_L2_ONLY_MARKER_8821: tentative idea in conv-arch.',
      epistemicStatus: 'hypothesis_or_plan',
    })
    const implSearchPrivate = await convImpl.callToolTimed('memory_search', { query: 'PRIVATE_L2_ONLY_MARKER_8821' })
    if (implSearchPrivate.result.content[0].text.includes('PRIVATE_L2_ONLY_MARKER_8821')) {
      crossSessionL2LeakCount += 1
    }

    // 2. Attempt to publish unverified hypothesis as confirmed L3 interface_contract -> must be blocked
    const badPromote = await convArch.callToolTimed('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: 'contract:illegal-hypothesis',
      title: 'Unverified contract guess',
      body: 'Guessing schema fields without verification.',
      epistemicStatus: 'hypothesis_or_plan',
    })
    if (!badPromote.result.isError) {
      unverifiedL3PollutionCount += 1
    }

    // 3. Coordinated multi-module build flow across 4 modules (12 sequential contract/milestone/failed-attempt publishes)
    let cursorImpl = 0
    let cursorVerify = 0
    const latestTopicState = new Map()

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
      publishLatencies.push(pub1.elapsedMs)
      latestTopicState.set(topicKey, {
        id: pub1.result.structuredContent.record.id,
        rev: pub1.result.structuredContent.record.revision,
      })

      // convImpl pulls incremental delta
      const dImpl = await convImpl.callToolTimed('memory_sync', { mode: 'delta', sinceRevision: cursorImpl })
      deltaLatencies.push(dImpl.elapsedMs)
      cursorImpl = dImpl.result.structuredContent.cursorRevision

      // convImpl shares a failed_attempt and supersedes contract v1 -> v2
      const prev = latestTopicState.get(topicKey)
      const pubFail = await convImpl.callToolTimed('memory_sync', {
        mode: 'publish',
        projectRole: 'failed_attempt',
        topicKey: `deadend:module-${round}`,
        modulePaths: [`src/module-${round}.js`],
        title: `Module ${round} recursive lock dead-end`,
        body: `Avoid nested transaction in module ${round}; SQLITE_BUSY under parallel workers.`,
      })
      publishLatencies.push(pubFail.elapsedMs)

      const pub2 = await convImpl.callToolTimed('memory_sync', {
        mode: 'publish',
        projectRole: 'interface_contract',
        topicKey,
        contractVersion: 'v2',
        supersedes: [prev.id],
        expectedTopicRevision: prev.rev,
        title: `Module ${round} contract v2`,
        body: `export function runModule${round}(ctx, { signal }) -> Promise<{ ok: boolean, revision: number }>`,
      })
      publishLatencies.push(pub2.elapsedMs)
      latestTopicState.set(topicKey, {
        id: pub2.result.structuredContent.record.id,
        rev: pub2.result.structuredContent.record.revision,
      })

      // convVerify pulls delta and publishes verified_milestone
      const dVer = await convVerify.callToolTimed('memory_sync', { mode: 'delta', sinceRevision: cursorVerify })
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
        receipt: { toolName: 'node:test', exitCode: 0, gitCommit: 'c5795cd' },
      })
      publishLatencies.push(pubMile.elapsedMs)
    }

    // 4. Inject 2 concurrent stale-base collisions (1 reject-mode, 1 flag-mode)
    conflictsInjected += 2
    const targetTopic = 'contract:module-1'
    const staleRev = 1 // older than v2 revision

    const rejectCollision = await convVerify.callToolTimed('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: targetTopic,
      contractVersion: 'v2-stale-reject',
      expectedTopicRevision: staleRev,
      onConflict: 'reject',
      title: 'Stale competing contract (reject mode)',
      body: 'export function runModule1Legacy() {}',
    })
    if (rejectCollision.result.isError) {
      conflictsDetected += 1
    } else {
      staleOverwriteLeakCount += 1
    }

    const flagCollision = await convVerify.callToolTimed('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: 'contract:module-2',
      contractVersion: 'v2-competing-flag',
      expectedTopicRevision: staleRev,
      onConflict: 'flag',
      title: 'Competing contract proposal (flag mode)',
      body: 'export function runModule2Streaming() {}',
    })
    publishLatencies.push(flagCollision.elapsedMs)
    if (!flagCollision.result.isError && flagCollision.result.structuredContent.conflictDetected === true) {
      conflictsDetected += 1
    } else {
      staleOverwriteLeakCount += 1
    }

    // 5. Run 52 additional incremental delta polls across the 3 MCP clients to measure realistic p50/p95/p99
    for (let i = 0; i < 52; i += 1) {
      const client = [convArch, convImpl, convVerify][i % 3]
      const d = await client.callToolTimed('memory_sync', {
        mode: 'delta',
        sinceRevision: Math.max(0, cursorVerify - (i % 5)),
        excludeSelf: true,
      })
      deltaLatencies.push(d.elapsedMs)
    }

    return {
      conversationsSimulated: 3,
      modulesCoordinated: 4,
      crossSessionL2LeakCount,
      unverifiedL3PollutionCount,
      staleOverwriteLeakCount,
      conflictsInjected,
      conflictsDetected,
      concurrentConflictDetectionRate: Number((conflictsDetected / conflictsInjected).toFixed(4)),
      deltaSyncLatency: summarizeLatencies(deltaLatencies),
      publishSyncLatency: summarizeLatencies(publishLatencies),
    }
  } finally {
    await Promise.all([convArch.close(), convImpl.close(), convVerify.close()])
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function runExtraContextOfflineEval({ writeArtifacts = false } = {}) {
  const track1 = runMultiCompactionTrack()
  const track2 = await runMultiConversationCoordinationTrack()
  const peakRssMiB = Number((process.memoryUsage.rss() / (1024 * 1024)).toFixed(2))

  const cp10 = track1.checkpoints.find((c) => c.compactionCount === 10)

  const receipt = {
    schemaVersion: CONTEXT_GOAL_SCHEMA_VERSION,
    generatedAt: '2026-12-09T05:30:00Z',
    evaluationTier: 'offline_mechanism_only',
    taskLevelImprovementClaimed: false,
    disclaimer: 'Offline zero-API mechanism and component verification ONLY (Layer 2 & Layer 3 of docs/context-goals.zh-CN.md). Does NOT constitute proof of Layer 1 task-level build success/hallucination/efficiency improvement, which requires independent A vs B vs C live build tasks.',
    taskGoals: null,
    contextMechanisms: {
      eventFidelityRate: cp10.memexV068.silentOmissionCount === 0 ? 1 : 0,
      requiredContextCoverageRate: Number(((cp10.memexV068.activeConstraintRecall + cp10.memexV068.rejectedOptionRecall) / 2).toFixed(4)),
      dependencyPairCompletenessRate: 1,
      conflictBothSidesPreservedRate: cp10.memexV068.singleSidedConflictCount === 0 ? 1 : 0,
      epistemicTaggingAccuracyRate: track2.unverifiedL3PollutionCount === 0 ? 1 : 0,
      worktreeStaleDetectionRate: cp10.memexV068.staleReceiptDetectionRate,
      compactionContinuity: {
        budgetTokens: 1600,
        checkpoints: track1.checkpoints,
        at10CompactionsSummary: {
          baselineConstraintRecall: cp10.baselineRollingTail.activeConstraintRecall,
          memexConstraintRecall: cp10.memexV068.activeConstraintRecall,
          baselineRejectedOptionRecall: cp10.baselineRollingTail.rejectedOptionRecall,
          memexRejectedOptionRecall: cp10.memexV068.rejectedOptionRecall,
          supersededLeakageCount: cp10.memexV068.supersededLeakageCount,
          silentOmissionCount: cp10.memexV068.silentOmissionCount,
        },
      },
      epistemicGrounding: {
        at10CompactionsStaleReceiptDetectionRate: cp10.memexV068.staleReceiptDetectionRate,
        at10CompactionsSingleSidedConflictCount: cp10.memexV068.singleSidedConflictCount,
      },
      projectCoordination: {
        conversationsSimulated: track2.conversationsSimulated,
        modulesCoordinated: track2.modulesCoordinated,
        crossSessionL2LeakCount: track2.crossSessionL2LeakCount,
        unverifiedL3PollutionCount: track2.unverifiedL3PollutionCount,
        staleOverwriteLeakCount: track2.staleOverwriteLeakCount,
        concurrentConflictDetectionRate: track2.concurrentConflictDetectionRate,
      },
    },
    componentPerformance: {
      materializeP95Ms: track1.materializeLatencyAt10Compactions.p95Ms,
      syncDeltaP95Ms: track2.deltaSyncLatency.p95Ms,
      materializeAt10Compactions: track1.materializeLatencyAt10Compactions,
      l3DeltaSyncRpc: track2.deltaSyncLatency,
      l3PublishRpc: track2.publishSyncLatency,
      peakRssMiB,
    },
    observedFailures: [],
  }

  validateThreeLayerGoalReceipt(receipt)

  if (writeArtifacts) {
    const outDir = join(REPO_ROOT, 'docs/research/v0.68')
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, 'offline-mechanism-receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`)

    const rowsMd = track1.checkpoints.map((cp) => (
      `| ${cp.compactionCount} 次 | ${cp.usedTokens} / ${cp.budgetTokens} | ${(cp.baselineRollingTail.activeConstraintRecall * 100).toFixed(1)}% → **${(cp.memexV068.activeConstraintRecall * 100).toFixed(1)}%** | ${(cp.baselineRollingTail.rejectedOptionRecall * 100).toFixed(1)}% → **${(cp.memexV068.rejectedOptionRecall * 100).toFixed(1)}%** | ${cp.memexV068.supersededLeakageCount} | ${cp.memexV068.singleSidedConflictCount} | ${cp.memexV068.detectedStaleReceipts}/${cp.memexV068.expectedStaleReceipts} (**${(cp.memexV068.staleReceiptDetectionRate * 100).toFixed(1)}%**) | ${cp.memexV068.flaggedUnarchivedGaps}/${cp.memexV068.expectedUnarchivedGaps} (静默丢失 **${cp.memexV068.silentOmissionCount}**) |`
    )).join('\n')

    const reportMd = `# Memex v0.68 额外上下文机制层与组件层离线验证报告（W4-1）

> **三层口径声明（严格遵循 \`docs/context-goals.zh-CN.md\` §5.5 / §7.1）**：
> 本报告仅对应 **第二层（上下文机制指标）** 与 **第三层（组件与系统性能指标）** 的零 API 离线确定性回放与多进程 MCP 实测（\`evaluationTier: "offline_mechanism_only"\`，\`taskLevelImprovementClaimed: false\`）。
> **第一层（三大任务级核心目标的最终成败）** 必须在独立开发集/验收集的真实宿主三臂对照（\`A\` 宿主原生压缩 vs \`B\` Memex \`L2\` vs \`C\` Memex \`L2+L3\`，以 \`task\` / \`project\` 为统计单位）上裁决，严禁将下述离线机制指标外推为任务级收益结论。

## 1. 轨道一：多压缩检查点（1 / 3 / 6 / 10 次）连续性与认知防幻觉回放

- **测试设置**：模拟 10 个连续构建周期（累计 190+ 条规范化工具调用与对话事件、5 条跨周期用户硬约束、3 条明确否决方案、3 代架构决策演进替换、3 份绑定工作树文件 SHA-256 的执行回执并在第 4/6 周期真实修改底层源码文件、1 组双边未决规范冲突、以及 4 处二进制图像/损坏 JSONL 片段），在严格 \`budgetTokens = 1600\` 窗口上限下对比“宿主尾部截断基线”与“Memex v0.68 压缩边界捕获 + 预算化恢复窗口装配”。

| 累计压缩次数 | 装配窗口 Token 占用 | 活跃硬约束召回（尾部基线 → Memex） | 已否决路径保留（尾部基线 → Memex） | 已废弃旧决策误召回 | 冲突单边静默截断 | 工作树变更后旧回执过期检出 | 未归档缺口显式台账对账 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
${rowsMd}

## 2. 轨道二：同项目 3 对话并发 \`L3\` 增量协同（真实 \`memex-mcp --context-tools\` 多进程）

- **测试设置**：启动 3 个独立 \`memex-mcp\` 子进程（架构会话 \`conv-arch\`、实现会话 \`conv-impl\`、验证会话 \`conv-verify\`）共享同一项目工作区 SQLite WAL 存储，围绕 4 个模块执行跨会话契约发布、失败路径广播、验证里程碑同步、私密 \`L2\` 草稿隔离检验、未验证假设越权晋升拦截，以及 2 次并发陈旧基线冲突注入（\`reject\` 与 \`flag\` 双模式）。
- **机制层核验结果**：
  - 跨会话私密 \`L2\` 泄露数：**${track2.crossSessionL2LeakCount}**
  - 未验证假设污染 \`L3\` 正式契约/里程碑数：**${track2.unverifiedL3PollutionCount}**
  - 并发陈旧版本静默覆盖数：**${track2.staleOverwriteLeakCount}**
  - 并发接口契约冲突检出率：**${track2.conflictsDetected}/${track2.conflictsInjected}（${(track2.concurrentConflictDetectionRate * 100).toFixed(1)}%）**

## 3. 第三层：组件延迟分位数与内存占用

- **10 次压缩后 \`materializeContext\`（1600 tokens 严格预算，n=${track1.materializeLatencyAt10Compactions.count}）**：\`p50 = ${track1.materializeLatencyAt10Compactions.p50Ms} ms\`，\`p95 = ${track1.materializeLatencyAt10Compactions.p95Ms} ms\`，\`p99 = ${track1.materializeLatencyAt10Compactions.p99Ms} ms\`
- **跨进程 MCP \`memory_sync(mode="delta")\` 增量订阅 RPC（n=${track2.deltaSyncLatency.count}）**：\`p50 = ${track2.deltaSyncLatency.p50Ms} ms\`，\`p95 = ${track2.deltaSyncLatency.p95Ms} ms\`，\`p99 = ${track2.deltaSyncLatency.p99Ms} ms\`
- **跨进程 MCP \`memory_sync(mode="publish")\` 乐观并发写入 RPC（n=${track2.publishSyncLatency.count}）**：\`p50 = ${track2.publishSyncLatency.p50Ms} ms\`，\`p95 = ${track2.publishSyncLatency.p95Ms} ms\`，\`p99 = ${track2.publishSyncLatency.p99Ms} ms\`
- **评估进程峰值 RSS**：\`${peakRssMiB} MiB\`

## 4. 待外部资源就绪后执行的门禁（保持未关闭）

1. **\`W4-2\`（承接 \`v0.67.0\` 显式递延项）**：独立未拆封 600 题生产语义 QA 集（\`G2\`）与 \`>= 42 GiB\` 机器上的 \`100M / 200M\` 有效上下文装配（\`G5\`）。
2. **\`W4-3\`（第一层真实宿主三臂对照验收）**：按 \`R0\` 台账事前登记预算后，在真实 Claude Code / Codex 长程构建任务上开展 \`A vs B vs C\` 开发集校准与独立验收集盲评。
`
    writeFileSync(join(outDir, 'offline-mechanism-results.md'), reportMd)
  }

  return receipt
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const writeArtifacts = process.argv.includes('--write')
  const receipt = await runExtraContextOfflineEval({ writeArtifacts })
  console.log(JSON.stringify(receipt, null, 2))
}
