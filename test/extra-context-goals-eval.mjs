import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateThreeLayerGoalReceipt } from '@qiuxu/memex-core/context-goal-schema'
import { runExtraContextOfflineEval } from '../scripts/extra-context-goals-eval.mjs'

test('W4-1: offline multi-compaction (1/3/6/10) and 3-conversation L3 coordination benchmark passes strict three-layer separation invariants', async () => {
  const receipt = await runExtraContextOfflineEval({ writeArtifacts: false })
  assert.equal(validateThreeLayerGoalReceipt(receipt), true)
  assert.equal(receipt.evaluationTier, 'offline_mechanism_only')
  assert.equal(receipt.taskLevelImprovementClaimed, false)
  assert.equal(receipt.taskGoals, null)

  for (const cp of receipt.contextMechanisms.compactionContinuity.checkpoints) {
    assert.equal(cp.withinBudget, true, `checkpoint ${cp.compactionCount} exceeded budget`)
    assert.equal(cp.memexV068.activeConstraintRecall, 1, `checkpoint ${cp.compactionCount} lost active constraint`)
    assert.equal(cp.memexV068.rejectedOptionRecall, 1, `checkpoint ${cp.compactionCount} lost rejected option`)
    assert.equal(cp.memexV068.supersededLeakageCount, 0, `checkpoint ${cp.compactionCount} leaked superseded decision`)
    assert.equal(cp.memexV068.singleSidedConflictCount, 0, `checkpoint ${cp.compactionCount} had single-sided conflict clipping`)
    assert.equal(cp.memexV068.staleReceiptDetectionRate, 1, `checkpoint ${cp.compactionCount} missed stale worktree receipt`)
    assert.equal(cp.memexV068.silentOmissionCount, 0, `checkpoint ${cp.compactionCount} had silent compaction omission`)
  }

  const cp10 = receipt.contextMechanisms.compactionContinuity.checkpoints.find((c) => c.compactionCount === 10)
  assert.ok(
    cp10.memexV068.activeConstraintRecall > cp10.baselineRollingTail.activeConstraintRecall,
    '10-compaction continuity must outperform rolling-tail truncation on early constraints',
  )

  const coord = receipt.contextMechanisms.projectCoordination
  assert.equal(coord.crossSessionL2LeakCount, 0)
  assert.equal(coord.unverifiedL3PollutionCount, 0)
  assert.equal(coord.staleOverwriteLeakCount, 0)
  assert.equal(coord.concurrentConflictDetectionRate, 1)
})
