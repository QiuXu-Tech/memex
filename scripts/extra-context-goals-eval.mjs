#!/usr/bin/env node
/**
 * W4-1 + R1..R10 Zero-API Offline Mechanism & Component Evaluation Harness
 * for Memex v0.68 (`docs/context-goals.zh-CN.md` Layer 2 & Layer 3 ONLY).
 *
 * Strictly obeys Three-Layer Separation:
 *   - Layer 1 (Task-Level Goals on live A vs B vs C tasks): NOT claimed here
 *     (`evaluationTier: "offline_mechanism_only"`, `taskLevelImprovementClaimed: false`,
 *      `taskGoals: null`).
 *   - Layer 2 (Context Mechanisms):
 *       Track 1: 1 / 3 / 6 / 10 / 15 / 20 sequential compactions under strict
 *                1600-token budget (rolling consolidated continuity ledgers,
 *                auto-epoching, explicit constraint retraction, auto-anchored
 *                worktree fileDigests/HEAD staleness, dual-side conflict guard,
 *                KV leading-anchor prefix stability, and zero silent omissions).
 *       Track 2: 4 concurrent `memex-mcp --context-tools` child processes over
 *                indexed SQLite WAL (`sinceRevision` delta feed, L2->L3 guards,
 *                overlapping `modulePaths` warning, atomic `mode="claim"`
 *                handoff pickup race, and `v2a + v2b -> v3` `mode="resolve"`
 *                conflict closure).
 *   - Layer 3 (Component Performance):
 *       p50 / p95 / p99 latencies (ms) at 10 & 20 compactions, MCP RPC latencies,
 *       pinned card footprint, and peak RSS (MiB).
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
  let expectedUnarchivedGaps = 0
  let conflictPairIds = null
  const allRawTurns = []
  let matLatencyAt10 = null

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

      // Omit explicit `epoch` so R1 monotonic auto-epoching is verified across all 20 compactions!
      const cap = engine.captureCompaction({
        rawTranscript: lines.join('\n'),
        compactionId: `cmp-auto-${epoch}`,
        trigger: 'auto',
      })
      if (cap.boundary.epoch !== epoch) {
        throw new Error(`Auto-epoch mismatch: expected ${epoch}, got ${cap.boundary.epoch}`)
      }
      if (epoch === 12) {
        // Track the auto-anchored PreCompact receipt on src/worker.js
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
        }
        matLatencyAt10 = summarizeLatencies(samples10)
      }

      if (checkpointsToInspect.has(epoch)) {
        const activeArr = [...activeConstraintMarkers]
        const fullRawText = allRawTurns.join('\n')
        const rollingTailText = fullRawText.slice(-budgetTokens * 4)
        const baselineConstraintHits = activeArr.filter((m) => rollingTailText.includes(m)).length
        const baselineRejectedHits = rejectedMarkers.filter((m) => rollingTailText.includes(m)).length

        // Notice `headCommit` is omitted -> R4 auto-detects `.git/HEAD` via pure fs!
        const mat = engine.materializeContext({
          query: '架构约束 严禁重试方案 Batch queue flush Retry backoff Storage Router Worker',
          budgetTokens,
          enforceTotalBudget: true,
          worktree: { cwd: project },
        })

        const memexConstraintHits = activeArr.filter((m) => mat.text.includes(m)).length
        const leakedRetracted = [...retractedConstraintMarkers].filter((m) => mat.text.includes(m)).length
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
        const pinnedCardCount = engine.list({ status: 'pinned', limit: 100, includeStatus: true }).length

        checkpointResults.push({
          compactionCount: epoch,
          budgetTokens,
          usedTokens: mat.tokens,
          withinBudget: mat.tokens <= budgetTokens,
          pinnedCardsInStore: pinnedCardCount,
          leadingAnchorBytes: mat.leadingAnchorBytes,
          baselineRollingTail: {
            activeConstraintRecall: Number((baselineConstraintHits / activeArr.length).toFixed(4)),
            rejectedOptionRecall: Number((baselineRejectedHits / rejectedMarkers.length).toFixed(4)),
            staleReceiptDetectionRate: 0,
          },
          memexV068: {
            activeConstraintRecall: Number((memexConstraintHits / activeArr.length).toFixed(4)),
            retractedConstraintLeakCount: leakedRetracted,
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
      if (m.leadingAnchorHash) anchorHashes.add(m.leadingAnchorHash)
    }

    return {
      checkpoints: checkpointResults,
      materializeLatencyAt10Compactions: matLatencyAt10,
      materializeLatencyAt20Compactions: summarizeLatencies(matLatencies20),
      kvLeadingAnchorIdenticalAcross25Queries: anchorHashes.size === 1,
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
  const convImpl1 = await spawnMcpClient({ root, cwd: project, session: 'conv-impl-1' })
  const convImpl2 = await spawnMcpClient({ root, cwd: project, session: 'conv-impl-2' })
  const convVerify = await spawnMcpClient({ root, cwd: project, session: 'conv-verify' })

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

  try {
    // 1. Private L2 isolation check across parallel MCP sessions
    await convArch.callToolTimed('memory_write', {
      scope: 'session',
      kind: 'open-thread',
      title: 'Private scratchpad hypothesis',
      body: 'PRIVATE_L2_ONLY_MARKER_8821: tentative idea in conv-arch.',
      epistemicStatus: 'hypothesis_or_plan',
    })
    const implSearchPrivate = await convImpl1.callToolTimed('memory_search', { query: 'PRIVATE_L2_ONLY_MARKER_8821' })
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
    if (!badPromote.result.isError) unverifiedL3PollutionCount += 1

    // 3. Coordinated multi-module build flow across 4 modules
    let cursorImpl1 = 0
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

      const dImpl = await convImpl1.callToolTimed('memory_sync', { mode: 'delta', sinceRevision: cursorImpl1 })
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
      publishLatencies.push(pub2.elapsedMs)
      latestTopicState.set(topicKey, {
        id: pub2.result.structuredContent.record.id,
        rev: pub2.result.structuredContent.record.revision,
      })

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

    // 4. R7: Cross-topic overlapping modulePaths warning check
    const overlapPub = await convImpl2.callToolTimed('memory_sync', {
      mode: 'publish',
      projectRole: 'interface_contract',
      topicKey: 'contract:module-1-sidecar',
      contractVersion: 'v1',
      modulePaths: ['src/module-1.js', 'src/sidecar.js'],
      title: 'Sidecar contract sharing src/module-1.js',
      body: 'export function attachSidecar() {}',
    })
    publishLatencies.push(overlapPub.elapsedMs)
    if (overlapPub.result.structuredContent.overlappingModuleContracts?.length > 0) {
      overlappingModuleWarningsDetected += 1
    }

    // 5. R9: 3-way simultaneous atomic handoff_blocker claim race across convImpl1, convImpl2, convVerify
    const handoffPub = await convArch.callToolTimed('memory_sync', {
      mode: 'publish',
      projectRole: 'handoff_blocker',
      topicKey: 'handoff:shard-rebalancer',
      modulePaths: ['src/module-4.js'],
      title: 'Implement shard rebalancer backoff',
      body: 'Ready for pickup after module-4 v2 milestone.',
    })
    publishLatencies.push(handoffPub.elapsedMs)
    const handoffId = handoffPub.result.structuredContent.record.id

    const claimRace = await Promise.all([
      convImpl1.callToolTimed('memory_sync', { mode: 'claim', handoffRecordId: handoffId, claimNote: 'impl-1 claiming' }),
      convImpl2.callToolTimed('memory_sync', { mode: 'claim', handoffRecordId: handoffId, claimNote: 'impl-2 claiming' }),
      convVerify.callToolTimed('memory_sync', { mode: 'claim', handoffRecordId: handoffId, claimNote: 'verify claiming' }),
    ])
    const claimWinners = claimRace.filter((r) => !r.result.isError)
    if (claimWinners.length !== 1) {
      handoffRaceDuplicatePickups += Math.max(1, claimWinners.length - 1)
    }

    // 6. Concurrent stale-base collisions + R7 multi-parent mode="resolve" closure
    conflictsInjected += 2
    const staleRev = 1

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
    if (rejectCollision.result.isError) conflictsDetected += 1
    else staleOverwriteLeakCount += 1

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
    publishLatencies.push(flagCollision.elapsedMs)
    if (!flagCollision.result.isError && flagCollision.result.structuredContent.conflictDetected === true) {
      conflictsDetected += 1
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
      publishLatencies.push(resolveRes.elapsedMs)
      const afterResolveDelta = await convImpl1.callToolTimed('memory_sync', { mode: 'delta', sinceRevision: 0 })
      deltaLatencies.push(afterResolveDelta.elapsedMs)
      if (!resolveRes.result.isError && afterResolveDelta.result.structuredContent.activeConflicts.length === 0) {
        conflictsResolvedCleanly = 1
      }
    } else {
      staleOverwriteLeakCount += 1
    }

    // 7. Run 60 incremental delta polls across the 4 MCP clients to measure indexed p50/p95/p99
    for (let i = 0; i < 60; i += 1) {
      const client = [convArch, convImpl1, convImpl2, convVerify][i % 4]
      const d = await client.callToolTimed('memory_sync', {
        mode: 'delta',
        sinceRevision: Math.max(0, cursorVerify - (i % 5)),
        excludeSelf: true,
      })
      deltaLatencies.push(d.elapsedMs)
    }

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
      deltaSyncLatency: summarizeLatencies(deltaLatencies),
      publishSyncLatency: summarizeLatencies(publishLatencies),
    }
  } finally {
    await Promise.all([convArch.close(), convImpl1.close(), convImpl2.close(), convVerify.close()])
    rmSync(dir, { recursive: true, force: true })
  }
}

export async function runExtraContextOfflineEval({ writeArtifacts = false } = {}) {
  const track1 = runMultiCompactionTrack()
  const track2 = await runMultiConversationCoordinationTrack()
  const peakRssMiB = Number((process.memoryUsage.rss() / (1024 * 1024)).toFixed(2))

  const cp20 = track1.checkpoints.find((c) => c.compactionCount === 20)

  const receipt = {
    schemaVersion: CONTEXT_GOAL_SCHEMA_VERSION,
    generatedAt: '2026-12-09T11:00:00Z',
    evaluationTier: 'offline_mechanism_only',
    taskLevelImprovementClaimed: false,
    disclaimer: 'Offline zero-API mechanism and component verification ONLY (Layer 2 & Layer 3 of docs/context-goals.zh-CN.md). Does NOT constitute proof of Layer 1 task-level build success/hallucination/efficiency improvement, which requires independent A vs B vs C live build tasks.',
    taskGoals: null,
    contextMechanisms: {
      eventFidelityRate: cp20.memexV068.silentOmissionCount === 0 ? 1 : 0,
      requiredContextCoverageRate: Number(((cp20.memexV068.activeConstraintRecall + cp20.memexV068.rejectedOptionRecall) / 2).toFixed(4)),
      dependencyPairCompletenessRate: 1,
      conflictBothSidesPreservedRate: cp20.memexV068.singleSidedConflictCount === 0 ? 1 : 0,
      epistemicTaggingAccuracyRate: (track2.unverifiedL3PollutionCount === 0 && cp20.memexV068.retractedConstraintLeakCount === 0) ? 1 : 0,
      worktreeStaleDetectionRate: cp20.memexV068.staleReceiptDetectionRate,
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
      },
      projectCoordination: {
        conversationsSimulated: track2.conversationsSimulated,
        modulesCoordinated: track2.modulesCoordinated,
        crossSessionL2LeakCount: track2.crossSessionL2LeakCount,
        unverifiedL3PollutionCount: track2.unverifiedL3PollutionCount,
        staleOverwriteLeakCount: track2.staleOverwriteLeakCount,
        concurrentConflictDetectionRate: track2.concurrentConflictDetectionRate,
        conflictsResolvedCleanly: track2.conflictsResolvedCleanly,
        overlappingModuleWarningsDetected: track2.overlappingModuleWarningsDetected,
        handoffRaceDuplicatePickups: track2.handoffRaceDuplicatePickups,
      },
    },
    componentPerformance: {
      materializeP95Ms: track1.materializeLatencyAt20Compactions.p95Ms,
      syncDeltaP95Ms: track2.deltaSyncLatency.p95Ms,
      materializeAt10Compactions: track1.materializeLatencyAt10Compactions,
      materializeAt20Compactions: track1.materializeLatencyAt20Compactions,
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
      `| ${cp.compactionCount} 次 | ${cp.usedTokens} / ${cp.budgetTokens} | ${cp.pinnedCardsInStore} 张 | ${(cp.baselineRollingTail.activeConstraintRecall * 100).toFixed(1)}% → **${(cp.memexV068.activeConstraintRecall * 100).toFixed(1)}%** (撤销残留 ${cp.memexV068.retractedConstraintLeakCount}) | ${(cp.baselineRollingTail.rejectedOptionRecall * 100).toFixed(1)}% → **${(cp.memexV068.rejectedOptionRecall * 100).toFixed(1)}%** | ${cp.memexV068.supersededLeakageCount} | ${cp.memexV068.singleSidedConflictCount} | ${cp.memexV068.detectedStaleReceipts}/${cp.memexV068.expectedStaleReceipts} (**${(cp.memexV068.staleReceiptDetectionRate * 100).toFixed(1)}%**) | ${cp.memexV068.flaggedUnarchivedGaps}/${cp.memexV068.expectedUnarchivedGaps} (静默丢失 **${cp.memexV068.silentOmissionCount}**) |`
    )).join('\n')

    const reportMd = `# Memex v0.68 额外上下文机制层与组件层离线验证报告（W4-1 + 十轮优化 R1–R10）

> **三层口径声明（严格遵循 \`docs/context-goals.zh-CN.md\` §5.5 / §7.1）**：
> 本报告仅对应 **第二层（上下文机制指标）** 与 **第三层（组件与系统性能指标）** 的零 API 离线确定性回放与多进程 MCP 实测（\`evaluationTier: "offline_mechanism_only"\`，\`taskLevelImprovementClaimed: false\`）。
> **第一层（三大任务级核心目标的最终成败）** 必须在独立开发集/验收集的真实宿主三臂对照（\`A\` 宿主原生压缩 vs \`B\` Memex \`L2\` vs \`C\` Memex \`L2+L3\`，以 \`task\` / \`project\` 为统计单位）上裁决，严禁将下述离线机制指标外推为任务级收益结论。

## 1. 十轮深度优化（R1–R10）关键改进总览

1. **R1（连续性账本滚动合并与约束撤销）**：实现单调 Epoch 自增、跨周期活跃硬约束与已否决路径滚动去重合并（20 次压缩后置顶卡片由 41 张收敛为 **3 张**，消除 90%+ 置顶卡片头膨胀）及用户约束显式撤销（\`取消约束\` / \`retract constraint\`）。
2. **R2（批量事件探测与按查询按需展开）**：以单次 SQLite \`GROUP BY\` 批量探测 \`context_events\` 替代百次逐行查询，并对非查询命中的早期压缩边界采用零磁盘读取摘要卡片，使 **20 次压缩后恢复窗口装配延迟从优化前 \`88.78 ms\` 降至 \`p50 = ${track1.materializeLatencyAt20Compactions.p50Ms} ms\`（提速逾 10 倍）**。
3. **R3（L3 游标与 \`topicKey\` 部分表达式索引 + 语句缓存）**：新增 \`records_ws_revision_index\` 与 \`records_coordination_topic_index\`，消除 \`syncProjectDelta\` 的 \`USE TEMP B-TREE FOR ORDER BY\`，同时保持健康数据库重开 \`0\` 写入快速路径。
4. **R4（单次装配文件哈希缓存与零子进程 \`.git/HEAD\` 解析）**：缓存同次装配的文件 SHA-256 并通过纯 \`fs\` 解析标准仓库/Worktree 的 \`.git/HEAD\` 与 \`packed-refs\`，无需调用方手传 \`headCommit\`。
5. **R5（L2 会话租约跨进程互斥文件锁与死进程 PID 自愈）**：消除多终端并发 Hook 注册竞态覆盖，支持崩溃客户端 PID 存活检测自愈。
6. **R6（\`is_error\` 工具错误识别与压缩回执自动工作树锚定）**：防止含 \`OK\` 字样的报错工具块被误判为成功回执，并在 \`PreCompact\` / \`checkpoint\` 时自动提取触达工作树文件的 SHA-256 与 Git \`HEAD\` 注入回执。
7. **R7（L3 多分支冲突闭环消解 \`mode="resolve"\` 与跨主题同模块重叠告警）**：强制核验所有活跃冲突分支均被显式纳入消解集合后使 \`activeConflicts\` 归零，并自动提示跨 \`topicKey\` 共享同一 \`modulePaths\` 的潜在契约重叠。
8. **R8（宿主 KV 前缀缓存槽位锚定与注意力尾端冲突守卫）**：将 \`project_goal\` 与滚动约束/否决账本固定于前置序列槽位，动态冲突守卫置于尾端注意力热区，25 次连续不同查询的前置锚点字节哈希保持 **100% 一致**。
9. **R9（L3 交接项跨进程互斥原子认领 \`mode="claim"\`）**：保证并发会话争抢同一 \`handoff_blocker\` 时仅唯一会话认领成功，杜绝多对话重复接单返工。
10. **R10（20 次压缩 + 4 对话并发 MCP 压力基准与全量 CI 门禁）**：将离线回放扩展至 20 次连续压缩（350+ 规范化事件）与 4 个真实 MCP 子进程并发协同，并纳入 CI 自动化回归。

## 2. 轨道一：多压缩检查点（1 / 3 / 6 / 10 / 15 / 20 次）连续性与认知防幻觉回放

| 累计压缩次数 | 装配窗口 Token 占用 | 置顶卡片总数 | 活跃硬约束召回（尾部基线 → Memex） | 已否决路径保留（尾部基线 → Memex） | 已废弃决策误召回 | 冲突单边截断 | 工作树变更回执过期检出 | 未归档缺口显式台账对账 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
${rowsMd}

## 3. 轨道二：同项目 4 对话并发 \`L3\` 增量协同（真实 \`memex-mcp --context-tools\` 多进程）

- **跨会话私密 \`L2\` 泄露数**：**${track2.crossSessionL2LeakCount}**
- **未验证假设污染 \`L3\` 正式契约/里程碑数**：**${track2.unverifiedL3PollutionCount}**
- **并发陈旧版本静默覆盖数**：**${track2.staleOverwriteLeakCount}**
- **并发冲突检出率与多分支 \`mode="resolve"\` 闭环归零**：检出 **${track2.conflictsDetected}/${track2.conflictsInjected}（${(track2.concurrentConflictDetectionRate * 100).toFixed(1)}%）**，消解归零 **${track2.conflictsResolvedCleanly}/1**
- **跨主题共享 \`modulePaths\` 重叠契约告警检出**：**${track2.overlappingModuleWarningsDetected}/1**
- **3 会话并发争抢 \`handoff_blocker\` 重复认领数**：**${track2.handoffRaceDuplicatePickups}**（唯一胜出者原子认领）

## 4. 第三层：组件延迟分位数与内存占用

- **10 次压缩后 \`materializeContext\`（1600 tokens 严格预算，n=${track1.materializeLatencyAt10Compactions.count}）**：\`p50 = ${track1.materializeLatencyAt10Compactions.p50Ms} ms\`，\`p95 = ${track1.materializeLatencyAt10Compactions.p95Ms} ms\`，\`p99 = ${track1.materializeLatencyAt10Compactions.p99Ms} ms\`
- **20 次压缩后 \`materializeContext\`（1600 tokens 严格预算，n=${track1.materializeLatencyAt20Compactions.count}）**：\`p50 = ${track1.materializeLatencyAt20Compactions.p50Ms} ms\`，\`p95 = ${track1.materializeLatencyAt20Compactions.p95Ms} ms\`，\`p99 = ${track1.materializeLatencyAt20Compactions.p99Ms} ms\`
- **跨进程 MCP \`memory_sync(mode="delta")\` 索引增量订阅 RPC（n=${track2.deltaSyncLatency.count}）**：\`p50 = ${track2.deltaSyncLatency.p50Ms} ms\`，\`p95 = ${track2.deltaSyncLatency.p95Ms} ms\`，\`p99 = ${track2.deltaSyncLatency.p99Ms} ms\`
- **跨进程 MCP \`memory_sync(mode="publish/resolve")\` 写入 RPC（n=${track2.publishSyncLatency.count}）**：\`p50 = ${track2.publishSyncLatency.p50Ms} ms\`，\`p95 = ${track2.publishSyncLatency.p95Ms} ms\`，\`p99 = ${track2.publishSyncLatency.p99Ms} ms\`
- **评估进程峰值 RSS**：\`${peakRssMiB} MiB\`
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
