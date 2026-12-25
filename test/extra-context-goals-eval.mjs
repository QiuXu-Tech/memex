import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import v8 from 'node:v8'
import vm from 'node:vm'
import { validateThreeLayerGoalReceipt } from '@qiuxu/memex-core/context-goal-schema'
import {
  EPISTEMIC_GROUND_TRUTH_SAMPLES,
  MemoryWatermarkSampler,
  formatRatioMetric,
  runExtraContextOfflineEval,
  scoreDependencyPairCompleteness,
  scoreEpistemicTaggingGroundTruth,
  scoreEventFidelity,
} from '../scripts/extra-context-goals-eval.mjs'

test('W4-1 + MR-04..MR-07: 20-compaction & 4-conversation MCP offline mechanism benchmark passes ground-truth, file-barrier contention, memory watermark, and report gates', async () => {
  const tmpOut = mkdtempSync(join(tmpdir(), 'memex-mr04-07-out-'))
  try {
    const receipt = await runExtraContextOfflineEval({
      writeArtifacts: true,
      writeRunDir: true,
      outputDir: tmpOut,
    })
    assert.equal(validateThreeLayerGoalReceipt(receipt), true)
    assert.equal(receipt.evaluationTier, 'offline_mechanism_only')
    assert.equal(receipt.taskLevelImprovementClaimed, false)
    assert.equal(receipt.taskGoals, null)

    // MR-07: True UTC timestamps, unique runId, full runIdentity, and isolated run directory archive
    assert.notEqual(receipt.generatedAt, '2026-12-09T11:00:00Z', 'generatedAt must not be hardcoded')
    assert.ok(typeof receipt.runId === 'string' && receipt.runId.startsWith('v068-offline-'))
    assert.ok(Date.parse(receipt.startedAt) <= Date.parse(receipt.generatedAt))
    assert.match(receipt.runIdentity.gitHeadCommit, /^[0-9a-f]{40}$/)
    assert.equal(typeof receipt.runIdentity.worktreeDirty, 'boolean')
    assert.equal(receipt.runIdentity.nodeVersion, process.version)
    assert.ok(receipt.runIdentity.cpuLogicalCores >= 1)
    assert.ok(receipt.runIdentity.totalMemoryGiB > 0)
    assert.equal(receipt.runIdentity.requestAccounting.failedRequests, 0)
    assert.ok(receipt.runIdentity.requestAccounting.totalRequests > 120)

    const archivedRunReceiptPath = join(tmpOut, 'runs', receipt.runId, 'receipt.json')
    assert.equal(existsSync(archivedRunReceiptPath), true, 'must archive receipt under runs/<runId>/receipt.json')
    const archivedJson = JSON.parse(readFileSync(archivedRunReceiptPath, 'utf8'))
    assert.equal(archivedJson.runId, receipt.runId)

    // MR-06 & MR-05 (4): Verify generated Markdown report has NO "88.78" / "逾 10 倍" and uses "0/0（不适用）"
    const reportMd = readFileSync(join(tmpOut, 'offline-mechanism-results.md'), 'utf8')
    assert.equal(reportMd.includes('88.78'), false, 'formal report must not retain unpaired 88.78 ms constant')
    assert.equal(reportMd.includes('逾 10 倍'), false, 'formal report must not contain erroneous >10x claim')
    assert.equal(reportMd.includes('0/0 (**100.0%**)'), false, '0/0 checkpoints must never render as 100.0%')
    assert.equal(reportMd.includes('0/0（不适用）'), true, '0/0 checkpoints must explicitly render as 0/0（不适用）')

    // MR-05: Direct ground-truth audit of all 6 mechanism metrics
    const ma = receipt.contextMechanisms.metricAudit
    assert.ok(ma.eventFidelityRate.denominator >= 350, `expected >= 350 archived canonical events, got ${ma.eventFidelityRate.denominator}`)
    assert.equal(ma.eventFidelityRate.numerator, ma.eventFidelityRate.denominator)
    assert.equal(ma.eventFidelityRate.rate, 1)
    assert.equal(ma.dependencyPairCompletenessRate.denominator, 162)
    assert.equal(ma.dependencyPairCompletenessRate.numerator, 162)
    assert.equal(ma.dependencyPairCompletenessRate.rate, 1)
    assert.deepEqual(ma.dependencyPairCompletenessRate.brokenCallIds, [])
    assert.equal(ma.epistemicTaggingAccuracyRate.denominator, 24)
    assert.equal(ma.epistemicTaggingAccuracyRate.numerator, 24)
    assert.equal(ma.epistemicTaggingAccuracyRate.rate, 1)

    // Track 1 checkpoints & 0/0 not_applicable semantics
    const cc = receipt.contextMechanisms.compactionContinuity
    assert.equal(cc.kvLeadingAnchorIdenticalAcross25Queries, true)
    assert.equal(cc.checkpoints.length, 6)

    for (const cp of cc.checkpoints) {
      assert.equal(cp.withinBudget, true, `checkpoint ${cp.compactionCount} exceeded budget`)
      assert.ok(cp.pinnedCardsInStore <= 3, `rolling continuity consolidation must bound pinned cards <= 3`)
      assert.equal(cp.memexV068.activeConstraintRecall, 1)
      assert.equal(cp.memexV068.retractedConstraintLeakCount, 0)
      assert.equal(cp.memexV068.rejectedOptionRecall, 1)
      assert.equal(cp.memexV068.supersededLeakageCount, 0)
      assert.equal(cp.memexV068.singleSidedConflictCount, 0)
      assert.equal(cp.memexV068.silentOmissionCount, 0)

      if (cp.memexV068.expectedStaleReceipts === 0) {
        assert.equal(cp.memexV068.staleReceiptDetectionStatus, 'not_applicable')
        assert.equal(cp.memexV068.staleReceiptDetectionRate, null)
        assert.equal(cp.memexV068.staleReceiptDetection.applicableRate, null)
      } else {
        assert.equal(cp.memexV068.staleReceiptDetectionStatus, 'measured')
        assert.equal(cp.memexV068.staleReceiptDetectionRate, 1)
      }

      if (cp.memexV068.expectedUnarchivedGaps === 0) {
        assert.equal(cp.memexV068.unarchivedGapAccountingStatus, 'not_applicable')
        assert.equal(cp.memexV068.unarchivedGapAccounting.applicableRate, null)
      } else {
        assert.equal(cp.memexV068.unarchivedGapAccountingStatus, 'measured')
        assert.equal(cp.memexV068.unarchivedGapAccounting.applicableRate, 1)
      }
    }

    const cp20 = cc.checkpoints.find((c) => c.compactionCount === 20)
    assert.ok(cp20.memexV068.activeConstraintRecall > cp20.baselineRollingTail.activeConstraintRecall)

    // MR-04: Track 2 sequential vs file-barrier simultaneous contention breakdown
    const coord = receipt.contextMechanisms.projectCoordination
    assert.equal(coord.conversationsSimulated, 4)
    assert.equal(coord.crossSessionL2LeakCount, 0)
    assert.equal(coord.unverifiedL3PollutionCount, 0)
    assert.equal(coord.staleOverwriteLeakCount, 0)
    assert.equal(coord.concurrentConflictDetectionRate, 1)
    assert.equal(coord.conflictsResolvedCleanly, 2)
    assert.equal(coord.overlappingModuleWarningsDetected, 1)
    assert.equal(coord.handoffRaceDuplicatePickups, 0)

    const eb = coord.executionBreakdown
    assert.equal(eb.sequentialWorkflowChecks.coordinatedModuleRounds, 4)
    assert.equal(eb.simultaneousBarrierPublishContention.barrierSynchronized, true)
    assert.equal(eb.simultaneousBarrierPublishContention.barrierReadyFilesVerified, 4)
    assert.equal(eb.simultaneousBarrierPublishContention.participants, 4)
    assert.equal(eb.simultaneousBarrierPublishContention.conflictsFlaggedCount, 4)
    assert.equal(eb.simultaneousBarrierPublishContention.silentOverwriteCount, 0)
    assert.equal(eb.simultaneousBarrierPublishContention.resolvedCleanly, 1)
    assert.equal(eb.simultaneousClaimContention.barrierSynchronized, true)
    assert.equal(eb.simultaneousClaimContention.barrierReadyFilesVerified, 4)
    assert.equal(eb.simultaneousClaimContention.winnerCount, 1)
    assert.equal(eb.simultaneousClaimContention.rejectedContendersCount, 3)
    assert.equal(eb.simultaneousClaimContention.duplicatePickups, 0)

    // MR-07: Parent + 4 MCP children memory telemetry
    const perf = receipt.componentPerformance
    assert.ok(perf.materializeAt20Compactions.minMs > 0)
    assert.ok(perf.materializeAt20Compactions.minMs <= perf.materializeAt20Compactions.p50Ms)
    assert.equal(perf.peakRssMiB, perf.memoryTelemetry.processGroupConcurrentPeakRssMiB)
    assert.ok(perf.memoryTelemetry.parentPeakRssMiB >= perf.memoryTelemetry.parentEndRssMiB)
    assert.equal(perf.memoryTelemetry.mcpChildrenPeakRssMiB.length, 4)
    for (const childEntry of perf.memoryTelemetry.mcpChildrenPeakRssMiB) {
      assert.ok(childEntry.peakRssMiB > 10, `MCP child ${childEntry.session} peak RSS should be > 10 MiB`)
    }
    assert.ok(
      perf.memoryTelemetry.processGroupConcurrentPeakRssMiB > perf.memoryTelemetry.parentPeakRssMiB + 30,
      'processGroupConcurrentPeakRssMiB must capture live concurrent MCP child processes',
    )
  } finally {
    rmSync(tmpOut, { recursive: true, force: true })
  }
})

test('MR-05: fault-injection sensitivity tests accurately detect dropped/reordered/tampered events, broken tool dependency pairs, misclassified epistemic traps, and 0/0 empty sets', () => {
  // 0. 0/0 not_applicable semantics
  assert.equal(formatRatioMetric(0, 0), '0/0（不适用）')
  assert.equal(formatRatioMetric(2, 2), '2/2 (**100.0%**)')
  assert.deepEqual(scoreEventFidelity([], []), {
    numerator: 0,
    denominator: 0,
    rate: null,
    status: 'not_applicable',
    mismatches: [],
  })
  assert.deepEqual(
    scoreDependencyPairCompleteness([{ id: 'e1', sequence: 1, role: 'user', type: 'message', content: 'hello' }]),
    {
      numerator: 0,
      denominator: 0,
      rate: null,
      status: 'not_applicable',
      brokenCallIds: [],
      issues: [],
    },
  )
  const emptyEpistemic = scoreEpistemicTaggingGroundTruth(null, [])
  assert.equal(emptyEpistemic.status, 'not_applicable')
  assert.equal(emptyEpistemic.rate, null)

  // 1. Event fidelity fault injections: missing event, reordered sequence, tampered body
  const baseEvents = [
    { id: 'rec1:1:0', recordId: 'rec1', sequence: 1, blockIndex: 0, role: 'user', type: 'message', content: 'Keep SQLite WAL.' },
    { id: 'rec1:2:0', recordId: 'rec1', sequence: 2, blockIndex: 0, role: 'assistant', type: 'tool_call', toolName: 'Bash', toolCallId: 'c1', content: '{"cmd":"test"}' },
    { id: 'rec1:3:0', recordId: 'rec1', sequence: 3, blockIndex: 0, role: 'tool', type: 'tool_result', toolCallId: 'c1', content: 'OK (exit code: 0)' },
    { id: 'rec1:4:0', recordId: 'rec1', sequence: 4, blockIndex: 0, role: 'assistant', type: 'message', content: 'All green.' },
  ]
  const cleanFidelity = scoreEventFidelity(baseEvents, structuredClone(baseEvents))
  assert.equal(cleanFidelity.numerator, 4)
  assert.equal(cleanFidelity.denominator, 4)
  assert.equal(cleanFidelity.rate, 1)

  // 1a. Dropped trailing event
  const dropped = scoreEventFidelity(baseEvents, baseEvents.slice(0, 3))
  assert.equal(dropped.numerator, 3)
  assert.equal(dropped.denominator, 4)
  assert.equal(dropped.rate, 0.75)
  assert.deepEqual(dropped.mismatches[0].reasons, ['missing_event'])

  // 1b. Reordered events (swap index 1 and 2)
  const reorderedArr = [baseEvents[0], baseEvents[2], baseEvents[1], baseEvents[3]]
  const reordered = scoreEventFidelity(baseEvents, reorderedArr)
  assert.equal(reordered.numerator, 2)
  assert.equal(reordered.denominator, 4)
  assert.equal(reordered.rate, 0.5)
  assert.ok(reordered.mismatches.some((m) => m.reasons.includes('non_monotonic_sequence_order')))

  // 1c. Tampered event content body
  const tamperedArr = structuredClone(baseEvents)
  tamperedArr[0].content = 'Keep SQLite DELETE journal.'
  const tampered = scoreEventFidelity(baseEvents, tamperedArr)
  assert.equal(tampered.numerator, 3)
  assert.equal(tampered.denominator, 4)
  assert.equal(tampered.rate, 0.75)
  assert.deepEqual(tampered.mismatches[0].reasons, ['content_sha256_mismatch'])

  // 2. Dependency pair completeness fault injections: missing tool_result, duplicate tool_call_id, orphan tool_result, reversed order
  const cleanDepEvents = [
    { id: '1', sequence: 1, role: 'assistant', type: 'tool_call', toolCallId: 'call_a', content: '{}' },
    { id: '2', sequence: 2, role: 'tool', type: 'tool_result', toolCallId: 'call_a', content: 'ok' },
    { id: '3', sequence: 3, role: 'assistant', type: 'tool_call', toolCallId: 'call_b', content: '{}' },
    { id: '4', sequence: 4, role: 'tool', type: 'tool_result', toolCallId: 'call_b', content: 'ok' },
  ]
  assert.equal(scoreDependencyPairCompleteness(cleanDepEvents).rate, 1)

  // 2a. Missing tool_result for call_b
  const missingRes = scoreDependencyPairCompleteness(cleanDepEvents.slice(0, 3))
  assert.equal(missingRes.numerator, 1)
  assert.equal(missingRes.denominator, 2)
  assert.equal(missingRes.rate, 0.5)
  assert.deepEqual(missingRes.brokenCallIds, ['call_b'])

  // 2b. Duplicate tool_call_id on call_a + orphan tool_result call_orphan + reversed order call_rev
  const multiFaultDep = scoreDependencyPairCompleteness([
    { id: '1', sequence: 1, role: 'assistant', type: 'tool_call', toolCallId: 'call_a', content: '{}' },
    { id: '2', sequence: 2, role: 'assistant', type: 'tool_call', toolCallId: 'call_a', content: '{}' },
    { id: '3', sequence: 3, role: 'tool', type: 'tool_result', toolCallId: 'call_a', content: 'ok' },
    { id: '4', sequence: 4, role: 'tool', type: 'tool_result', toolCallId: 'call_orphan', content: 'orphan' },
    { id: '5', sequence: 5, role: 'tool', type: 'tool_result', toolCallId: 'call_rev', content: 'early' },
    { id: '6', sequence: 6, role: 'assistant', type: 'tool_call', toolCallId: 'call_rev', content: '{}' },
    { id: '7', sequence: 7, role: 'assistant', type: 'tool_call', toolCallId: 'call_ok', content: '{}' },
    { id: '8', sequence: 8, role: 'tool', type: 'tool_result', toolCallId: 'call_ok', content: 'ok' },
  ])
  assert.equal(multiFaultDep.numerator, 1)
  assert.equal(multiFaultDep.denominator, 4)
  assert.equal(multiFaultDep.rate, 0.25)
  assert.deepEqual(multiFaultDep.brokenCallIds.sort(), ['call_a', 'call_orphan', 'call_rev'])

  // 3. Epistemic tagging ground-truth fault injection (24 samples)
  assert.equal(EPISTEMIC_GROUND_TRUTH_SAMPLES.length, 24)
  const cleanEpistemic = scoreEpistemicTaggingGroundTruth()
  assert.equal(cleanEpistemic.numerator, 24)
  assert.equal(cleanEpistemic.denominator, 24)
  assert.equal(cleanEpistemic.rate, 1)
  assert.equal(cleanEpistemic.misclassified.length, 0)

  // Inject naive buggy classifier that falls for the "OK" prefix in is_error=true (`uc-05`, `uc-06`)
  // and blindly trusts kind="decision" on unverified guesses (`hp-03`, `hp-04`)
  const buggyEpistemic = scoreEpistemicTaggingGroundTruth((sample) => {
    if (sample.id === 'uc-05' || sample.id === 'uc-06') return 'verified_receipt'
    if (sample.id === 'hp-03' || sample.id === 'hp-04') return 'design_decision'
    return sample.expectedStatus
  })
  assert.equal(buggyEpistemic.numerator, 20)
  assert.equal(buggyEpistemic.denominator, 24)
  assert.equal(buggyEpistemic.rate, Number((20 / 24).toFixed(6)))
  assert.equal(buggyEpistemic.perCategory.user_constraint.numerator, 4)
  assert.equal(buggyEpistemic.perCategory.hypothesis_or_plan.numerator, 4)
  assert.deepEqual(
    buggyEpistemic.misclassified.map((m) => m.id),
    ['uc-05', 'uc-06', 'hp-03', 'hp-04'],
  )
})

test('MR-07: MemoryWatermarkSampler captures transient 24 MiB allocation spike and never degrades to post-GC end RSS', async () => {
  v8.setFlagsFromString('--expose_gc')
  const gc = vm.runInNewContext('gc')
  gc()
  await new Promise((r) => setTimeout(r, 20))

  const sampler = new MemoryWatermarkSampler({ intervalMs: 10 })
  sampler.start({ ignorePreExistingKernelHwm: true })

  // Allocate and touch every page of a 24 MiB buffer
  let transientSpike = Buffer.alloc(24 * 1024 * 1024, 0x5a)
  assert.equal(transientSpike[0], 0x5a)
  sampler.sample('during-24mib-allocation')
  await new Promise((r) => setTimeout(r, 25))

  // Release buffer and force major GC before stopping sampler
  transientSpike = null
  gc()
  await new Promise((r) => setTimeout(r, 25))
  gc()

  const telemetry = sampler.stop()
  if (process.platform === 'linux') {
    assert.ok(
      telemetry.parentPeakRssMiB >= telemetry.parentEndRssMiB + 12,
      `expected parentPeakRssMiB (${telemetry.parentPeakRssMiB} MiB) to exceed post-GC parentEndRssMiB (${telemetry.parentEndRssMiB} MiB) by >= 12 MiB`,
    )
  } else {
    const rssDroppedAfterGc = telemetry.parentPeakRssMiB >= telemetry.parentEndRssMiB + 12
    const rssRoseAndManagedDropped = (
      telemetry.parentPeakRssMiB >= telemetry.parentBaselineRssMiB + 12
      && telemetry.parentPeakManagedMiB >= telemetry.parentEndManagedMiB + 12
    )
    assert.ok(
      rssDroppedAfterGc || rssRoseAndManagedDropped,
      `expected transient spike capture on ${process.platform}: baselineRss=${telemetry.parentBaselineRssMiB}, peakRss=${telemetry.parentPeakRssMiB}, endRss=${telemetry.parentEndRssMiB}, peakManaged=${telemetry.parentPeakManagedMiB}, endManaged=${telemetry.parentEndManagedMiB}`,
    )
  }
})
