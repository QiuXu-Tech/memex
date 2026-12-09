/**
 * Failure taxonomy and three-layer evaluation schema for Memex's three
 * extra-context task-level goals (`docs/context-goals.zh-CN.md` / W0-2).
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

export const FORBIDDEN_INFLATED_UNITS = Object.freeze([
  'query_replay',
  'compaction_checkpoint',
  'conversation_turn',
  'single_session_in_project',
])

export const THREE_ARM_CONDITIONS = Object.freeze({
  A_HOST_BASELINE: 'A_host_native_compaction',
  B_SESSION_EXTRA_CONTEXT: 'B_session_l2_extra_context',
  C_SESSION_AND_PROJECT_SHARED: 'C_session_l2_plus_project_l3',
})

export function isValidFailureCode(goalId, code) {
  const allowed = FAILURE_TAXONOMY[goalId]
  return Array.isArray(allowed) && allowed.includes(code)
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

/**
 * Validate a three-layer evaluation receipt and enforce anti-extrapolation
 * rules from `docs/context-goals.zh-CN.md` §5–§7.
 */
export function validateThreeLayerGoalReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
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
    if (!tg || typeof tg !== 'object') {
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
    const arms = tg.armsExecuted
    if (!Array.isArray(arms) || !arms.includes(THREE_ARM_CONDITIONS.A_HOST_BASELINE) || !arms.includes(THREE_ARM_CONDITIONS.B_SESSION_EXTRA_CONTEXT)) {
      throw new Error('context-goal-schema: task evaluation must include at least A_host_native_compaction and B_session_l2_extra_context')
    }
    if (receipt.evaluationTier === 'dev_task_calibration' && receipt.taskLevelImprovementClaimed === true) {
      throw new Error('context-goal-schema: dev_task_calibration cannot claim final task-level acceptance before thresholds are frozen')
    }
  }

  // Layer 2: Context mechanisms
  const cm = receipt.contextMechanisms
  if (!cm || typeof cm !== 'object') {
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
  if (!cp || typeof cp !== 'object') {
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
