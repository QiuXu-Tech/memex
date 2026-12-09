import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateThreeLayerGoalReceipt } from '@qiuxu/memex-core/context-goal-schema'
import { runExtraContextOfflineEval } from '../scripts/extra-context-goals-eval.mjs'

test('W4-1 + R1..R10: 20-compaction & 4-conversation MCP offline mechanism benchmark passes all continuity, grounding, KV-prefix, and coordination gates', async () => {
  const receipt = await runExtraContextOfflineEval({ writeArtifacts: false })
  assert.equal(validateThreeLayerGoalReceipt(receipt), true)
  assert.equal(receipt.evaluationTier, 'offline_mechanism_only')
  assert.equal(receipt.taskLevelImprovementClaimed, false)
  assert.equal(receipt.taskGoals, null)

  const cc = receipt.contextMechanisms.compactionContinuity
  assert.equal(cc.kvLeadingAnchorIdenticalAcross25Queries, true, 'leading KV anchor block must stay byte-identical across 25 distinct queries')
  assert.equal(cc.checkpoints.length, 6)

  for (const cp of cc.checkpoints) {
    assert.equal(cp.withinBudget, true, `checkpoint ${cp.compactionCount} exceeded budget`)
    assert.ok(cp.pinnedCardsInStore <= 3, `rolling continuity consolidation must bound pinned cards <= 3 (got ${cp.pinnedCardsInStore})`)
    assert.equal(cp.memexV068.activeConstraintRecall, 1, `checkpoint ${cp.compactionCount} lost active constraint`)
    assert.equal(cp.memexV068.retractedConstraintLeakCount, 0, `checkpoint ${cp.compactionCount} leaked retracted constraint`)
    assert.equal(cp.memexV068.rejectedOptionRecall, 1, `checkpoint ${cp.compactionCount} lost rejected option`)
    assert.equal(cp.memexV068.supersededLeakageCount, 0, `checkpoint ${cp.compactionCount} leaked superseded decision`)
    assert.equal(cp.memexV068.singleSidedConflictCount, 0, `checkpoint ${cp.compactionCount} had single-sided conflict clipping`)
    assert.equal(cp.memexV068.staleReceiptDetectionRate, 1, `checkpoint ${cp.compactionCount} missed stale worktree receipt`)
    assert.equal(cp.memexV068.silentOmissionCount, 0, `checkpoint ${cp.compactionCount} had silent compaction omission`)
  }

  const cp20 = cc.checkpoints.find((c) => c.compactionCount === 20)
  assert.ok(cp20.memexV068.activeConstraintRecall > cp20.baselineRollingTail.activeConstraintRecall)

  const coord = receipt.contextMechanisms.projectCoordination
  assert.equal(coord.conversationsSimulated, 4)
  assert.equal(coord.crossSessionL2LeakCount, 0)
  assert.equal(coord.unverifiedL3PollutionCount, 0)
  assert.equal(coord.staleOverwriteLeakCount, 0)
  assert.equal(coord.concurrentConflictDetectionRate, 1)
  assert.equal(coord.conflictsResolvedCleanly, 1)
  assert.equal(coord.overlappingModuleWarningsDetected, 1)
  assert.equal(coord.handoffRaceDuplicatePickups, 0)
})
