/**
 * Request filter, canonical `asOf` timestamp, and verification mode normalization
 * shared by `store.search`, `verifySearchEvidence`, rescue, stale probes, and conflict probes.
 *
 * @module @qiuxu/memex-core/evidence-query
 */
import { MEMORY_KINDS, MEMORY_SCOPES, MEMORY_STATUSES, normalizeEvidenceTimestamp } from '../index.js'

export const EVIDENCE_VERIFY_MODES = Object.freeze([
  'c0_retrieval_only',
  'c1_entity_scope',
  'c2_full_verification',
])

export function parseCanonicalAsOf(asOf, fallbackIso) {
  if (asOf === undefined) {
    const base = fallbackIso !== undefined ? normalizeEvidenceTimestamp(fallbackIso) : new Date().toISOString()
    if (base === undefined) throw new TypeError('memory: invalid fallback nowIso timestamp')
    return { asOfIso: base, asOfMs: Date.parse(base), explicitAsOf: false }
  }
  if (typeof asOf !== 'string') throw new TypeError('memory: asOf must be a valid UTC ISO timestamp string')
  const normalized = normalizeEvidenceTimestamp(asOf.trim(), true)
  if (normalized === undefined) {
    throw new TypeError(`memory: asOf "${asOf}" must be a valid ISO 8601 timestamp with an explicit timezone`)
  }
  return { asOfIso: normalized, asOfMs: Date.parse(normalized), explicitAsOf: true }
}

export function normalizeEvidenceQuery(input = {}, { visibility = {}, nowIso, allowEvalModes = false } = {}) {
  if (input === null || typeof input !== 'object') throw new TypeError('memory: search input must be an object')
  const query = String(input.query ?? '')
  const kind = input.kind
  if (kind !== undefined && !MEMORY_KINDS.includes(kind)) {
    throw new TypeError(`memory: unknown record kind "${kind}"`)
  }
  const status = input.status
  if (status !== undefined && !MEMORY_STATUSES.includes(status)) {
    throw new TypeError(`memory: unknown record status "${status}"`)
  }
  let source = input.source
  if (source !== undefined) {
    if (typeof source !== 'string' || !source.trim()) throw new TypeError('memory: source must be a non-empty string')
    source = source.trim()
  }
  let version = input.version
  if (version !== undefined) {
    if (typeof version !== 'string' || !version.trim() || source === undefined) {
      throw new TypeError('memory: version requires a non-empty source and version')
    }
    version = version.trim()
  }
  if (input.includeExpired !== undefined && typeof input.includeExpired !== 'boolean') {
    throw new TypeError('memory: includeExpired must be a boolean')
  }
  const includeExpired = input.includeExpired === true
  if (input.verifyEvidence !== undefined && typeof input.verifyEvidence !== 'boolean') {
    throw new TypeError('memory: verifyEvidence must be a boolean')
  }
  const verifyEvidence = input.verifyEvidence === true

  const verifyMode = input.verifyMode ?? 'c2_full_verification'
  if (!EVIDENCE_VERIFY_MODES.includes(verifyMode)) {
    throw new TypeError(`memory: verifyMode must be one of ${EVIDENCE_VERIFY_MODES.join(', ')}`)
  }
  const isAblation = verifyMode !== 'c2_full_verification'
  if (verifyEvidence && isAblation && allowEvalModes !== true) {
    throw new TypeError(`memory: ablation verifyMode "${verifyMode}" is disabled in production; enable allowEvalModes explicitly for research runs`)
  }

  const { asOfIso, asOfMs, explicitAsOf } = parseCanonicalAsOf(input.asOf, nowIso)
  if (explicitAsOf && (!verifyEvidence || isAblation)) {
    throw new TypeError('memory: asOf requires full evidence verification')
  }

  const workspaceKey = visibility.workspaceKey ?? input.workspaceKey
  const rawScopes = visibility.scopes ?? input.scopes
  const scopes = Array.isArray(rawScopes) ? Object.freeze(rawScopes.filter((s) => MEMORY_SCOPES.includes(s))) : undefined
  const scope = visibility.scope ?? input.scope
  const sessionId = visibility.sessionId ?? input.sessionId

  const excludeSuperseded = status === undefined
  const excludeExpired = !includeExpired

  function toStoreFilter(overrides = {}) {
    const nextKind = overrides.kind !== undefined ? overrides.kind : kind
    const nextStatus = overrides.status !== undefined ? overrides.status : status
    const nextSource = overrides.source !== undefined ? overrides.source : source
    const nextVersion = overrides.version !== undefined ? overrides.version : version
    return {
      ...(workspaceKey === undefined ? {} : { workspaceKey }),
      ...(scopes === undefined ? {} : { scopes: [...scopes] }),
      ...(scope === undefined ? {} : { scope }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(nextKind === undefined ? {} : { kind: nextKind }),
      ...(nextStatus === undefined ? {} : { status: nextStatus }),
      ...(nextSource === undefined ? {} : { source: nextSource }),
      ...(nextVersion === undefined ? {} : { version: nextVersion }),
      includeExpired: overrides.includeExpired ?? includeExpired,
      excludeSuperseded: overrides.excludeSuperseded ?? (nextStatus === undefined),
      excludeExpired: overrides.excludeExpired ?? !(overrides.includeExpired ?? includeExpired),
      asOfIso: overrides.asOfIso ?? asOfIso,
      ...(explicitAsOf && overrides.evidenceCutoff !== null ? { evidenceCutoff: overrides.evidenceCutoff ?? asOfIso } : {}),
    }
  }

  function matchesCardFilter(card) {
    if (!card || typeof card !== 'object') return false
    if (workspaceKey !== undefined && card.workspaceKey !== workspaceKey) return false
    if (scopes !== undefined) {
      if (!scopes.includes(card.scope)) return false
      if (card.scope === 'session' && sessionId !== undefined && card.sessionId !== sessionId) return false
    } else if (scope !== undefined) {
      if (card.scope !== scope) return false
      if (card.scope === 'session' && sessionId !== undefined && card.sessionId !== sessionId) return false
    }
    if (kind !== undefined && card.kind !== kind) return false
    if (status !== undefined && card.status !== status) return false
    if (source !== undefined && card.provenance?.evidence?.source !== source) return false
    if (version !== undefined && card.provenance?.evidence?.version !== version) return false
    return true
  }

  return Object.freeze({
    query,
    kind,
    status,
    source,
    version,
    includeExpired,
    excludeSuperseded,
    excludeExpired,
    workspaceKey,
    scopes,
    scope,
    sessionId,
    asOfIso,
    asOfMs,
    explicitAsOf,
    verifyEvidence,
    verifyMode,
    verificationLevel: isAblation ? 'ablation' : 'production',
    toStoreFilter,
    matchesCardFilter,
  })
}
