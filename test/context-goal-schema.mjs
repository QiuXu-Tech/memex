import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CONTEXT_GOAL_SCHEMA_VERSION,
  EXTRA_CONTEXT_GOALS,
  THREE_ARM_CONDITIONS,
  isValidFailureCode,
  validateThreeLayerGoalReceipt,
} from '../packages/memex-core/lib/context-goal-schema.js'

function baseReceipt() {
  return {
    schemaVersion: CONTEXT_GOAL_SCHEMA_VERSION,
    evaluationTier: 'offline_mechanism_only',
    taskLevelImprovementClaimed: false,
    taskGoals: null,
    contextMechanisms: {
      eventFidelityRate: 1.0,
      requiredContextCoverageRate: 1.0,
      dependencyPairCompletenessRate: 1.0,
      conflictBothSidesPreservedRate: 1.0,
      epistemicTaggingAccuracyRate: 1.0,
      worktreeStaleDetectionRate: 1.0,
    },
    componentPerformance: {
      materializeP95Ms: 4.2,
      syncDeltaP95Ms: 0.8,
    },
    observedFailures: [
      { goal: EXTRA_CONTEXT_GOALS.CONTINUITY, code: 'dropped_active_constraint', count: 0 },
      { goal: EXTRA_CONTEXT_GOALS.ANTI_HALLUCINATION, code: 'one_sided_conflict_clipping', count: 0 },
      { goal: EXTRA_CONTEXT_GOALS.COLLABORATION, code: 'silent_stale_overwrite', count: 0 },
    ],
  }
}

test('W0-2: valid offline mechanism receipt passes and enforces null taskGoals', () => {
  assert.equal(validateThreeLayerGoalReceipt(baseReceipt()), true)
  assert.equal(isValidFailureCode(EXTRA_CONTEXT_GOALS.CONTINUITY, 'session_bridge_visibility_gap'), true)
  assert.equal(isValidFailureCode(EXTRA_CONTEXT_GOALS.CONTINUITY, 'invented_code'), false)
})

test('W0-2: offline_mechanism_only and dev_task_calibration cannot claim task-level goal proof', () => {
  assert.throws(
    () => validateThreeLayerGoalReceipt({ ...baseReceipt(), taskLevelImprovementClaimed: true }),
    /cannot claim task-level goal improvements/,
  )

  const devReceipt = {
    ...baseReceipt(),
    evaluationTier: 'dev_task_calibration',
    taskLevelImprovementClaimed: true,
    taskGoals: {
      statisticalUnit: 'project',
      registeredN: 6,
      completedN: 5,
      failedOrTimedOutN: 1,
      armsExecuted: [
        THREE_ARM_CONDITIONS.A_HOST_BASELINE,
        THREE_ARM_CONDITIONS.B_SESSION_EXTRA_CONTEXT,
        THREE_ARM_CONDITIONS.C_SESSION_AND_PROJECT_SHARED,
      ],
    },
  }
  assert.throws(
    () => validateThreeLayerGoalReceipt(devReceipt),
    /dev_task_calibration cannot claim final task-level acceptance/,
  )
  assert.equal(validateThreeLayerGoalReceipt({ ...devReceipt, taskLevelImprovementClaimed: false }), true)
})

test('W0-2: task evaluation rejects inflated statistical units and dropped failed/timed-out tasks', () => {
  const badUnit = {
    ...baseReceipt(),
    evaluationTier: 'frozen_three_arm_acceptance',
    taskLevelImprovementClaimed: true,
    taskGoals: {
      statisticalUnit: 'compaction_checkpoint',
      registeredN: 20,
      completedN: 20,
      failedOrTimedOutN: 0,
      armsExecuted: [THREE_ARM_CONDITIONS.A_HOST_BASELINE, THREE_ARM_CONDITIONS.B_SESSION_EXTRA_CONTEXT],
    },
  }
  assert.throws(() => validateThreeLayerGoalReceipt(badUnit), /invalid statisticalUnit/)

  const droppedFailure = {
    ...badUnit,
    taskGoals: {
      ...badUnit.taskGoals,
      statisticalUnit: 'project_family',
      registeredN: 20,
      completedN: 18,
      failedOrTimedOutN: 0,
    },
  }
  assert.throws(() => validateThreeLayerGoalReceipt(droppedFailure), /denominator mismatch/)
})
