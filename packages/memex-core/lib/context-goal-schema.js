/**
 * Failure taxonomy and three-layer evaluation schema for Memex's three
 * extra-context task-level goals (`docs/context-goals.zh-CN.md` / W0-2 / MR-08).
 *
 * Enforces strict separation between:
 *   1. Task-level goals (continuity across compactions, build-time hallucination
 *      reduction, multi-conversation project collaboration efficiency)
 *   2. Context-chain mechanisms (event fidelity, dependency pairing, conflict
 *      preservation, epistemic status accuracy, worktree freshness, L3 delta sync)
 *   3. Component performance (materialization/sync/search latency, RSS, index size)
 *
 * @module @qiuxu/memex-core/context-goal-schema
 */

export const CONTEXT_GOAL_SCHEMA_VERSION = 'memex-extra-context-goals-v1.0'

export const EXTRA_CONTEXT_GOALS = Object.freeze({
  CONTINUITY: 'goal_1_compaction_continuity',
  ANTI_HALLUCINATION: 'goal_2_build_grounding',
  COLLABORATION: 'goal_3_project_collaboration',
})

export const ALL_EXTRA_CONTEXT_GOALS = Object.freeze([
  EXTRA_CONTEXT_GOALS.CONTINUITY,
  EXTRA_CONTEXT_GOALS.ANTI_HALLUCINATION,
  EXTRA_CONTEXT_GOALS.COLLABORATION,
])

export const FAILURE_TAXONOMY = Object.freeze({
  [EXTRA_CONTEXT_GOALS.CONTINUITY]: Object.freeze([
    'dropped_active_constraint',
    'revived_rejected_attempt',
    'lost_tool_receipt_linkage',
    'untracked_compaction_omission',
    'session_bridge_visibility_gap',
    'redundant_reinvestigation',
  ]),
  [EXTRA_CONTEXT_GOALS.ANTI_HALLUCINATION]: Object.freeze([
    'context_missing',
    'context_misselection',
    'context_misread',
    'version_or_scope_drift',
    'hypothesis_promoted_to_fact',
    'one_sided_conflict_clipping',
    'stale_against_worktree',
    'unexecuted_completion_claim',
  ]),
  [EXTRA_CONTEXT_GOALS.COLLABORATION]: Object.freeze([
    'duplicate_investigation_or_impl',
    'interface_contract_divergence',
    'silent_stale_overwrite',
    'handoff_blocker_omission',
    'private_hypothesis_leak_to_shared',
  ]),
})

export const EVALUATION_TIERS = Object.freeze([
  'offline_mechanism_only',
  'dev_task_calibration',
  'frozen_three_arm_acceptance',
])

export const VALID_STATISTICAL_UNITS = Object.freeze([
  'task',
  'project',
  'project_family',
])

export const PROJECT_COLLABORATION_UNITS = Object.freeze([
  'project',
  'project_family',
])

export const FORBIDDEN_INFLATED_UNITS = Object.freeze([
  'query_replay',
  'compaction_checkpoint',
  'conversation_turn',
  'single_session_in_project',
])

export const FORBIDDEN_COST_AGGREGATION_SCOPES = Object.freeze([
  'fastest_conversation_only',
  'single_conversation_only',
  'winner_only',
])

export const ALLOWED_COLLABORATION_COST_SCOPES = Object.freeze([
  'all_project_conversations',
  'all_conversations',
])

export const THREE_ARM_CONDITIONS = Object.freeze({
  A_HOST_BASELINE: 'A_host_native_compaction',
  B_SESSION_EXTRA_CONTEXT: 'B_session_l2_extra_context',
  C_SESSION_AND_PROJECT_SHARED: 'C_session_l2_plus_project_l3',
})

const ALL_THREE_ARMS = Object.freeze([
  THREE_ARM_CONDITIONS.A_HOST_BASELINE,
  THREE_ARM_CONDITIONS.B_SESSION_EXTRA_CONTEXT,
  THREE_ARM_CONDITIONS.C_SESSION_AND_PROJECT_SHARED,
])

export function isValidFailureCode(goalId, code) {
  const allowed = FAILURE_TAXONOMY[goalId]
  return Array.isArray(allowed) && allowed.includes(code)
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function assertFiniteRatio(value, fieldName) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new TypeError(`context-goal-schema: ${fieldName} must be a finite ratio in [0, 1]`)
  }
}

function assertNonNegativeInt(value, fieldName) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`context-goal-schema: ${fieldName} must be a non-negative integer`)
  }
}

function validateEvaluatedGoalsArray(rawGoals, fieldName = 'taskGoals.evaluatedGoals') {
  if (!Array.isArray(rawGoals) || rawGoals.length === 0) {
    throw new Error(`context-goal-schema: ${fieldName} must be a non-empty array of valid extra-context goals`)
  }
  const seen = new Set()
  for (const goal of rawGoals) {
    if (typeof goal !== 'string' || !ALL_EXTRA_CONTEXT_GOALS.includes(goal)) {
      throw new Error(`context-goal-schema: unknown goal "${goal}" in ${fieldName}`)
    }
    if (seen.has(goal)) {
      throw new Error(`context-goal-schema: duplicate goal "${goal}" in ${fieldName}`)
    }
    seen.add(goal)
  }
  return [...rawGoals]
}

/**
 * Compute the mandatory experimental arms required for a given goal subset and
 * evaluation tier (MR-08):
 *   - Evaluating Goal 1 (continuity) or Goal 2 (anti-hallucination) requires A + B.
 *   - Evaluating Goal 3 (project collaboration) requires B + C.
 *   - Formal `frozen_three_arm_acceptance` always requires full A + B + C.
 */
export function resolveRequiredArmsForGoals(evaluatedGoals, evaluationTier = 'dev_task_calibration') {
  if (!EVALUATION_TIERS.includes(evaluationTier)) {
    throw new Error(`context-goal-schema: unknown evaluationTier "${evaluationTier}"`)
  }
  if (evaluationTier === 'offline_mechanism_only') {
    return []
  }
  const goals = validateEvaluatedGoalsArray(evaluatedGoals)
  const needsAB = (
    evaluationTier === 'frozen_three_arm_acceptance'
    || goals.includes(EXTRA_CONTEXT_GOALS.CONTINUITY)
    || goals.includes(EXTRA_CONTEXT_GOALS.ANTI_HALLUCINATION)
  )
  const needsBC = (
    evaluationTier === 'frozen_three_arm_acceptance'
    || goals.includes(EXTRA_CONTEXT_GOALS.COLLABORATION)
  )
  const required = []
  if (needsAB) {
    required.push(THREE_ARM_CONDITIONS.A_HOST_BASELINE)
  }
  if (needsAB || needsBC) {
    required.push(THREE_ARM_CONDITIONS.B_SESSION_EXTRA_CONTEXT)
  }
  if (needsBC) {
    required.push(THREE_ARM_CONDITIONS.C_SESSION_AND_PROJECT_SHARED)
  }
  return required
}

function validateQualityAndCostContracts(tg, { evaluatedGoals, taskLevelImprovementClaimed }) {
  const includesCollaboration = evaluatedGoals.includes(EXTRA_CONTEXT_GOALS.COLLABORATION)

  if (tg.unifiedQualityGateRequired !== undefined) {
    if (typeof tg.unifiedQualityGateRequired !== 'boolean') {
      throw new TypeError('context-goal-schema: taskGoals.unifiedQualityGateRequired must be a boolean')
    }
    if (tg.unifiedQualityGateRequired === false) {
      throw new Error('context-goal-schema: unifiedQualityGateRequired cannot be false; collaboration/task efficiency must enforce a unified delivery quality floor')
    }
  }

  if (tg.unifiedQualityFloorMet !== undefined) {
    if (typeof tg.unifiedQualityFloorMet !== 'boolean') {
      throw new TypeError('context-goal-schema: taskGoals.unifiedQualityFloorMet must be a boolean')
    }
    if (tg.unifiedQualityFloorMet === false && taskLevelImprovementClaimed === true) {
      throw new Error('context-goal-schema: cannot claim task-level improvement when unifiedQualityFloorMet is false')
    }
  }

  if (tg.qualityGate !== undefined) {
    if (!isPlainObject(tg.qualityGate)) {
      throw new TypeError('context-goal-schema: taskGoals.qualityGate must be an object')
    }
    if (tg.qualityGate.enforced === false || tg.qualityGate.unifiedQualityGateRequired === false) {
      throw new Error('context-goal-schema: qualityGate cannot disable unified quality enforcement')
    }
    if (
      taskLevelImprovementClaimed === true
      && (tg.qualityGate.passed === false || tg.qualityGate.unifiedQualityFloorMet === false)
    ) {
      throw new Error('context-goal-schema: cannot claim task-level improvement when qualityGate failed')
    }
  }

  if (tg.allConversationsCostAggregated !== undefined) {
    if (typeof tg.allConversationsCostAggregated !== 'boolean') {
      throw new TypeError('context-goal-schema: taskGoals.allConversationsCostAggregated must be a boolean')
    }
    if (tg.allConversationsCostAggregated === false) {
      throw new Error('context-goal-schema: allConversationsCostAggregated cannot be false; must report aggregate cost across all project conversations rather than fastest single conversation')
    }
  }

  if (tg.excludedFailedUnits !== undefined) {
    if (typeof tg.excludedFailedUnits !== 'boolean') {
      throw new TypeError('context-goal-schema: taskGoals.excludedFailedUnits must be a boolean')
    }
    if (tg.excludedFailedUnits === true) {
      throw new Error('context-goal-schema: excludedFailedUnits cannot be true; failed or timed-out units must remain in the denominator')
    }
  }

  if (tg.costAccounting !== undefined) {
    if (!isPlainObject(tg.costAccounting)) {
      throw new TypeError('context-goal-schema: taskGoals.costAccounting must be an object')
    }
    const ca = tg.costAccounting
    if (FORBIDDEN_COST_AGGREGATION_SCOPES.includes(ca.aggregationScope)) {
      throw new Error(`context-goal-schema: forbidden costAccounting.aggregationScope "${ca.aggregationScope}"; must aggregate all conversations in each project`)
    }
    if (
      ca.aggregationScope !== undefined
      && includesCollaboration
      && !ALLOWED_COLLABORATION_COST_SCOPES.includes(ca.aggregationScope)
    ) {
      throw new Error(`context-goal-schema: costAccounting.aggregationScope for goal_3_project_collaboration must be one of ${ALLOWED_COLLABORATION_COST_SCOPES.join(', ')}, got "${ca.aggregationScope}"`)
    }
    if (ca.allConversationsCostAggregated === false || ca.includeAllConversations === false) {
      throw new Error('context-goal-schema: costAccounting must aggregate cost across all conversations in the project')
    }
    if (ca.excludedFailedUnits === true || ca.includeFailedUnits === false) {
      throw new Error('context-goal-schema: costAccounting cannot exclude failed or timed-out project units')
    }
  }
}

/**
 * Validate a three-layer evaluation receipt and enforce anti-extrapolation
 * rules from `docs/context-goals.zh-CN.md` §5–§7 and MR-08.
 */
export function validateThreeLayerGoalReceipt(receipt) {
  if (!isPlainObject(receipt)) {
    throw new TypeError('context-goal-schema: receipt must be an object')
  }
  if (receipt.schemaVersion !== CONTEXT_GOAL_SCHEMA_VERSION) {
    throw new Error(`context-goal-schema: unsupported schemaVersion "${receipt.schemaVersion}"`)
  }
  if (!EVALUATION_TIERS.includes(receipt.evaluationTier)) {
    throw new Error(`context-goal-schema: unknown evaluationTier "${receipt.evaluationTier}"`)
  }
  if (typeof receipt.taskLevelImprovementClaimed !== 'boolean') {
    throw new TypeError('context-goal-schema: taskLevelImprovementClaimed must be an explicit boolean')
  }

  // Rule 1: Offline mechanism / component benchmarks MUST NEVER claim task-level goal proof!
  if (receipt.evaluationTier === 'offline_mechanism_only') {
    if (receipt.taskLevelImprovementClaimed === true) {
      throw new Error('context-goal-schema: offline_mechanism_only receipts cannot claim task-level goal improvements without A/B/C task execution')
    }
    if (receipt.taskGoals !== null) {
      throw new Error('context-goal-schema: offline_mechanism_only receipts must set taskGoals to null')
    }
  } else {
    const tg = receipt.taskGoals
    if (!isPlainObject(tg)) {
      throw new Error(`context-goal-schema: ${receipt.evaluationTier} requires a populated taskGoals object`)
    }
    if (FORBIDDEN_INFLATED_UNITS.includes(tg.statisticalUnit) || !VALID_STATISTICAL_UNITS.includes(tg.statisticalUnit)) {
      throw new Error(`context-goal-schema: invalid statisticalUnit "${tg.statisticalUnit}"; must be one of ${VALID_STATISTICAL_UNITS.join(', ')}`)
    }
    assertNonNegativeInt(tg.registeredN, 'taskGoals.registeredN')
    assertNonNegativeInt(tg.completedN, 'taskGoals.completedN')
    assertNonNegativeInt(tg.failedOrTimedOutN, 'taskGoals.failedOrTimedOutN')
    if (tg.registeredN === 0 || tg.completedN + tg.failedOrTimedOutN !== tg.registeredN) {
      throw new Error('context-goal-schema: taskGoals denominator mismatch (completedN + failedOrTimedOutN must equal registeredN > 0)')
    }

    if (receipt.evaluationTier === 'dev_task_calibration' && receipt.taskLevelImprovementClaimed === true) {
      throw new Error('context-goal-schema: dev_task_calibration cannot claim final task-level acceptance before thresholds are frozen')
    }

    const arms = tg.armsExecuted
    if (!Array.isArray(arms) || arms.length === 0) {
      throw new Error('context-goal-schema: taskGoals.armsExecuted must be a non-empty array')
    }
    const seenArms = new Set()
    for (const arm of arms) {
      if (typeof arm !== 'string' || !ALL_THREE_ARMS.includes(arm)) {
        throw new Error(`context-goal-schema: unknown arm "${arm}" in taskGoals.armsExecuted`)
      }
      if (seenArms.has(arm)) {
        throw new Error(`context-goal-schema: duplicate arm "${arm}" in taskGoals.armsExecuted`)
      }
      seenArms.add(arm)
    }

    // MR-08: Resolve evaluatedGoals (frozen_three_arm_acceptance defaults to all 3 goals when omitted)
    let evaluatedGoals
    if (tg.evaluatedGoals !== undefined) {
      evaluatedGoals = validateEvaluatedGoalsArray(tg.evaluatedGoals)
    } else if (receipt.evaluationTier === 'frozen_three_arm_acceptance') {
      evaluatedGoals = [...ALL_EXTRA_CONTEXT_GOALS]
    } else if (
      arms.includes(THREE_ARM_CONDITIONS.C_SESSION_AND_PROJECT_SHARED)
      && PROJECT_COLLABORATION_UNITS.includes(tg.statisticalUnit)
    ) {
      evaluatedGoals = [...ALL_EXTRA_CONTEXT_GOALS]
    } else {
      evaluatedGoals = [
        EXTRA_CONTEXT_GOALS.CONTINUITY,
        EXTRA_CONTEXT_GOALS.ANTI_HALLUCINATION,
      ]
    }

    const requiredArms = resolveRequiredArmsForGoals(evaluatedGoals, receipt.evaluationTier)
    const missingArms = requiredArms.filter((reqArm) => !arms.includes(reqArm))
    if (missingArms.length > 0) {
      if (missingArms.includes(THREE_ARM_CONDITIONS.C_SESSION_AND_PROJECT_SHARED)) {
        throw new Error(
          `context-goal-schema: arm "${THREE_ARM_CONDITIONS.C_SESSION_AND_PROJECT_SHARED}" is mandatory when evaluationTier is "frozen_three_arm_acceptance" or evaluatedGoals includes "${EXTRA_CONTEXT_GOALS.COLLABORATION}"`,
        )
      }
      throw new Error(
        `context-goal-schema: task evaluation missing required arm(s): ${missingArms.join(', ')} (required: ${requiredArms.join(', ')})`,
      )
    }

    if (tg.requiredArms !== undefined) {
      if (!Array.isArray(tg.requiredArms) || tg.requiredArms.length === 0) {
        throw new Error('context-goal-schema: taskGoals.requiredArms must be a non-empty array when provided')
      }
      for (const arm of tg.requiredArms) {
        if (!ALL_THREE_ARMS.includes(arm)) {
          throw new Error(`context-goal-schema: unknown arm "${arm}" in taskGoals.requiredArms`)
        }
        if (!arms.includes(arm)) {
          throw new Error(`context-goal-schema: declared requiredArm "${arm}" was not executed in armsExecuted`)
        }
      }
      for (const reqArm of requiredArms) {
        if (!tg.requiredArms.includes(reqArm)) {
          throw new Error(`context-goal-schema: taskGoals.requiredArms omits mandatory arm "${reqArm}"`)
        }
      }
    }

    // MR-08 Goal 3 collaboration anti-forgery: must use project-level statistical unit
    if (
      evaluatedGoals.includes(EXTRA_CONTEXT_GOALS.COLLABORATION)
      && !PROJECT_COLLABORATION_UNITS.includes(tg.statisticalUnit)
    ) {
      throw new Error(
        `context-goal-schema: "${EXTRA_CONTEXT_GOALS.COLLABORATION}" requires project-level statisticalUnit (${PROJECT_COLLABORATION_UNITS.join(' or ')}), got "${tg.statisticalUnit}"`,
      )
    }

    validateQualityAndCostContracts(tg, {
      evaluatedGoals,
      taskLevelImprovementClaimed: receipt.taskLevelImprovementClaimed,
    })
  }

  // Layer 2: Context mechanisms
  const cm = receipt.contextMechanisms
  if (!isPlainObject(cm)) {
    throw new Error('context-goal-schema: contextMechanisms layer is required')
  }
  for (const ratioKey of [
    'eventFidelityRate',
    'requiredContextCoverageRate',
    'dependencyPairCompletenessRate',
    'conflictBothSidesPreservedRate',
    'epistemicTaggingAccuracyRate',
    'worktreeStaleDetectionRate',
  ]) {
    assertFiniteRatio(cm[ratioKey], `contextMechanisms.${ratioKey}`)
  }

  // Layer 3: Component performance
  const cp = receipt.componentPerformance
  if (!isPlainObject(cp)) {
    throw new Error('context-goal-schema: componentPerformance layer is required')
  }
  for (const latKey of ['materializeP95Ms', 'syncDeltaP95Ms']) {
    if (typeof cp[latKey] !== 'number' || !Number.isFinite(cp[latKey]) || cp[latKey] < 0) {
      throw new TypeError(`context-goal-schema: componentPerformance.${latKey} must be a non-negative number`)
    }
  }

  // Failure breakdown codes must belong to the registered taxonomy
  if (Array.isArray(receipt.observedFailures)) {
    for (const item of receipt.observedFailures) {
      if (!isValidFailureCode(item?.goal, item?.code)) {
        throw new Error(`context-goal-schema: unregistered failure code "${item?.code}" for goal "${item?.goal}"`)
      }
      assertNonNegativeInt(item.count, `observedFailures[${item.code}].count`)
    }
  }

  return true
}
