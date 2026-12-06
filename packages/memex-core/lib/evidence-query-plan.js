/**
 * Adaptive `source_first` vs `fts_first` query-plan selector for `#evidenceSearch`.
 *
 * Keeps candidate semantics and `(rank, r.rowid)` / `r.rowid` ordering identical
 * while switching large `source` buckets away from `CROSS JOIN records_fts` point
 * probes and `TEMP B-TREE` sorts.
 *
 * @module @qiuxu/memex-core/evidence-query-plan
 */

export const DEFAULT_PLAN_CALIBRATION = Object.freeze({
  calibrationVersion: 'v0.67-plan-cal-1',
  sourceFirstMaxRows: 32,
  anchorSourceFirstMaxRows: 256,
})

/**
 * Choose between `source_first` (`records INDEXED BY records_evidence_source_index CROSS JOIN records_fts`)
 * and `fts_first` (`records_fts JOIN records`) using a bounded index-only probe count.
 */
export function chooseEvidencePlan({
  hasSource = false,
  indexRowsCapped = 0,
  queryClass = 'fts',
  forcePlan,
  calibration = DEFAULT_PLAN_CALIBRATION,
} = {}) {
  if (forcePlan === 'source_first' || forcePlan === 'fts_first') {
    return {
      strategy: forcePlan,
      reason: 'forced_for_test',
      indexRowsCapped,
      threshold: calibration.sourceFirstMaxRows,
      queryClass,
    }
  }
  if (!hasSource) {
    return {
      strategy: 'fts_first',
      reason: 'unscoped_query',
      indexRowsCapped: 0,
      threshold: calibration.sourceFirstMaxRows,
      queryClass,
    }
  }
  const threshold = queryClass === 'anchor'
    ? (calibration.anchorSourceFirstMaxRows ?? 256)
    : (calibration.sourceFirstMaxRows ?? 32)
  if (indexRowsCapped <= threshold) {
    return {
      strategy: 'source_first',
      reason: 'small_source_bucket',
      indexRowsCapped,
      threshold,
      queryClass,
    }
  }
  return {
    strategy: 'fts_first',
    reason: 'large_source_bucket',
    indexRowsCapped,
    threshold,
    queryClass,
  }
}
