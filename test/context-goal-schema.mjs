import assert from 'node:assert/strict'
import test from 'node:test'
import {
  ALL_EXTRA_CONTEXT_GOALS,
  CONTEXT_GOAL_SCHEMA_VERSION,
  EXTRA_CONTEXT_GOALS,
  THREE_ARM_CONDITIONS,
  isValidFailureCode,
  resolveRequiredArmsForGoals,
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

function validThreeArmAcceptanceReceipt() {
  return {
    ...baseReceipt(),
    evaluationTier: 'frozen_three_arm_acceptance',
    taskLevelImprovementClaimed: true,
    taskGoals: {
      statisticalUnit: 'project',
      registeredN: 8,
      completedN: 7,
      failedOrTimedOutN: 1,
      armsExecuted: [
        THREE_ARM_CONDITIONS.A_HOST_BASELINE,
        THREE_ARM_CONDITIONS.B_SESSION_EXTRA_CONTEXT,
        THREE_ARM_CONDITIONS.C_SESSION_AND_PROJECT_SHARED,
      ],
    },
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
    ...validThreeArmAcceptanceReceipt(),
    taskGoals: {
      ...validThreeArmAcceptanceReceipt().taskGoals,
      statisticalUnit: 'compaction_checkpoint',
      registeredN: 20,
      completedN: 20,
      failedOrTimedOutN: 0,
    },
  }
  assert.throws(() => validateThreeLayerGoalReceipt(badUnit), /invalid statisticalUnit/)

  const droppedFailure = {
    ...validThreeArmAcceptanceReceipt(),
    taskGoals: {
      ...validThreeArmAcceptanceReceipt().taskGoals,
      statisticalUnit: 'project_family',
      registeredN: 20,
      completedN: 18,
      failedOrTimedOutN: 0,
    },
  }
  assert.throws(() => validateThreeLayerGoalReceipt(droppedFailure), /denominator mismatch/)
})

test('MR-08: A/B dev_task_calibration scoped to Goals 1 & 2 passes, while Goal 3 or frozen_three_arm_acceptance without Arm C is rejected', () => {
  const abDevCalibration = {
    ...baseReceipt(),
    evaluationTier: 'dev_task_calibration',
    taskLevelImprovementClaimed: false,
    taskGoals: {
      evaluatedGoals: [
        EXTRA_CONTEXT_GOALS.CONTINUITY,
        EXTRA_CONTEXT_GOALS.ANTI_HALLUCINATION,
      ],
      statisticalUnit: 'task',
      registeredN: 12,
      completedN: 11,
      failedOrTimedOutN: 1,
      armsExecuted: [
        THREE_ARM_CONDITIONS.A_HOST_BASELINE,
        THREE_ARM_CONDITIONS.B_SESSION_EXTRA_CONTEXT,
      ],
      requiredArms: [
        THREE_ARM_CONDITIONS.A_HOST_BASELINE,
        THREE_ARM_CONDITIONS.B_SESSION_EXTRA_CONTEXT,
      ],
    },
  }
  assert.equal(validateThreeLayerGoalReceipt(abDevCalibration), true)
  assert.deepEqual(
    resolveRequiredArmsForGoals([EXTRA_CONTEXT_GOALS.CONTINUITY, EXTRA_CONTEXT_GOALS.ANTI_HALLUCINATION], 'dev_task_calibration'),
    [THREE_ARM_CONDITIONS.A_HOST_BASELINE, THREE_ARM_CONDITIONS.B_SESSION_EXTRA_CONTEXT],
  )
  assert.deepEqual(
    resolveRequiredArmsForGoals([EXTRA_CONTEXT_GOALS.COLLABORATION], 'dev_task_calibration'),
    [THREE_ARM_CONDITIONS.B_SESSION_EXTRA_CONTEXT, THREE_ARM_CONDITIONS.C_SESSION_AND_PROJECT_SHARED],
  )

  // Missing Arm C in dev_task_calibration while evaluating Goal 3 -> reject
  assert.throws(
    () => validateThreeLayerGoalReceipt({
      ...abDevCalibration,
      taskGoals: {
        ...abDevCalibration.taskGoals,
        statisticalUnit: 'project',
        evaluatedGoals: [...ALL_EXTRA_CONTEXT_GOALS],
      },
    }),
    /C_session_l2_plus_project_l3" is mandatory/,
  )

  // Missing Arm C in frozen_three_arm_acceptance (even if evaluatedGoals only lists Goal 1+2 or is omitted) -> reject
  assert.throws(
    () => validateThreeLayerGoalReceipt({
      ...validThreeArmAcceptanceReceipt(),
      taskGoals: {
        ...validThreeArmAcceptanceReceipt().taskGoals,
        armsExecuted: [
          THREE_ARM_CONDITIONS.A_HOST_BASELINE,
          THREE_ARM_CONDITIONS.B_SESSION_EXTRA_CONTEXT,
        ],
      },
    }),
    /C_session_l2_plus_project_l3" is mandatory/,
  )
  assert.throws(
    () => validateThreeLayerGoalReceipt({
      ...validThreeArmAcceptanceReceipt(),
      taskGoals: {
        ...validThreeArmAcceptanceReceipt().taskGoals,
        evaluatedGoals: [EXTRA_CONTEXT_GOALS.CONTINUITY, EXTRA_CONTEXT_GOALS.ANTI_HALLUCINATION],
        armsExecuted: [
          THREE_ARM_CONDITIONS.A_HOST_BASELINE,
          THREE_ARM_CONDITIONS.B_SESSION_EXTRA_CONTEXT,
        ],
      },
    }),
    /C_session_l2_plus_project_l3" is mandatory/,
  )

  // Invalid evaluatedGoals: empty, duplicate, or unknown goal
  for (const invalidGoals of [
    [],
    [EXTRA_CONTEXT_GOALS.CONTINUITY, EXTRA_CONTEXT_GOALS.CONTINUITY],
    ['goal_4_nonexistent'],
  ]) {
    assert.throws(
      () => validateThreeLayerGoalReceipt({
        ...validThreeArmAcceptanceReceipt(),
        taskGoals: {
          ...validThreeArmAcceptanceReceipt().taskGoals,
          evaluatedGoals: invalidGoals,
        },
      }),
      /evaluatedGoals|unknown goal|duplicate goal/,
    )
  }
})

test('MR-08: Goal 3 rejects non-project statisticalUnit ("task" or "single_session_in_project") and accepts full A/B/C with "project" or "project_family"', () => {
  // Full A/B/C compatible with v068-three-arm-scorer.py output
  assert.equal(validateThreeLayerGoalReceipt(validThreeArmAcceptanceReceipt()), true)
  assert.equal(
    validateThreeLayerGoalReceipt({
      ...validThreeArmAcceptanceReceipt(),
      taskGoals: {
        ...validThreeArmAcceptanceReceipt().taskGoals,
        statisticalUnit: 'project_family',
        evaluatedGoals: [...ALL_EXTRA_CONTEXT_GOALS],
        unifiedQualityGateRequired: true,
        unifiedQualityFloorMet: true,
        allConversationsCostAggregated: true,
        excludedFailedUnits: false,
        qualityGate: { enforced: true, passed: true },
        costAccounting: {
          aggregationScope: 'all_project_conversations',
          allConversationsCostAggregated: true,
          excludedFailedUnits: false,
        },
      },
    }),
    true,
  )

  // Claiming Goal 3 collaboration on single-task statisticalUnit === 'task' -> reject!
  assert.throws(
    () => validateThreeLayerGoalReceipt({
      ...validThreeArmAcceptanceReceipt(),
      taskGoals: {
        ...validThreeArmAcceptanceReceipt().taskGoals,
        statisticalUnit: 'task',
      },
    }),
    /goal_3_project_collaboration" requires project-level statisticalUnit/,
  )

  // Claiming Goal 3 collaboration on inflated unit 'single_session_in_project' -> reject!
  assert.throws(
    () => validateThreeLayerGoalReceipt({
      ...validThreeArmAcceptanceReceipt(),
      taskGoals: {
        ...validThreeArmAcceptanceReceipt().taskGoals,
        statisticalUnit: 'single_session_in_project',
      },
    }),
    /invalid statisticalUnit/,
  )
})

test('MR-08: rejects fastest-conversation-only cost reporting, excluded failed projects, and disabled unified quality gates', () => {
  // 1. Only reporting fastest single conversation cost
  assert.throws(
    () => validateThreeLayerGoalReceipt({
      ...validThreeArmAcceptanceReceipt(),
      taskGoals: {
        ...validThreeArmAcceptanceReceipt().taskGoals,
        allConversationsCostAggregated: false,
      },
    }),
    /allConversationsCostAggregated cannot be false/,
  )
  assert.throws(
    () => validateThreeLayerGoalReceipt({
      ...validThreeArmAcceptanceReceipt(),
      taskGoals: {
        ...validThreeArmAcceptanceReceipt().taskGoals,
        costAccounting: {
          aggregationScope: 'fastest_conversation_only',
        },
      },
    }),
    /forbidden costAccounting\.aggregationScope "fastest_conversation_only"/,
  )

  // 2. Dropping / excluding failed or timed-out project units
  assert.throws(
    () => validateThreeLayerGoalReceipt({
      ...validThreeArmAcceptanceReceipt(),
      taskGoals: {
        ...validThreeArmAcceptanceReceipt().taskGoals,
        excludedFailedUnits: true,
      },
    }),
    /excludedFailedUnits cannot be true/,
  )
  assert.throws(
    () => validateThreeLayerGoalReceipt({
      ...validThreeArmAcceptanceReceipt(),
      taskGoals: {
        ...validThreeArmAcceptanceReceipt().taskGoals,
        costAccounting: {
          aggregationScope: 'all_project_conversations',
          excludedFailedUnits: true,
        },
      },
    }),
    /cannot exclude failed or timed-out project units/,
  )

  // 3. Disabling or failing unified delivery quality floor while claiming improvement
  assert.throws(
    () => validateThreeLayerGoalReceipt({
      ...validThreeArmAcceptanceReceipt(),
      taskGoals: {
        ...validThreeArmAcceptanceReceipt().taskGoals,
        unifiedQualityGateRequired: false,
      },
    }),
    /unifiedQualityGateRequired cannot be false/,
  )
  assert.throws(
    () => validateThreeLayerGoalReceipt({
      ...validThreeArmAcceptanceReceipt(),
      taskGoals: {
        ...validThreeArmAcceptanceReceipt().taskGoals,
        qualityGate: { enforced: true, passed: false },
      },
    }),
    /qualityGate failed/,
  )
  assert.throws(
    () => validateThreeLayerGoalReceipt({
      ...validThreeArmAcceptanceReceipt(),
      taskGoals: {
        ...validThreeArmAcceptanceReceipt().taskGoals,
        unifiedQualityFloorMet: false,
      },
    }),
    /unifiedQualityFloorMet is false/,
  )
})
