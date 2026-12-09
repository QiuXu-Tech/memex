/**
 * Shared CLI adapter configuration, manual marker parser, symlink-safe file I/O,
 * and UTF-16 surrogate-safe text chunking/clipping primitives for Claude Code
 * and OpenAI Codex adapters. Zero external dependencies.
 *
 * @module @qiuxu/memex-core/adapter-config
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { writeAtomicFileSync } from './runtime-primitives.js'

const MANUAL_START_MARKER = '<!-- memex:start -->'
const MANUAL_END_MARKER = '<!-- memex:end -->'
const MANUAL_SECTION_RE = /<!-- memex:start -->[\s\S]*?<!-- memex:end -->/
const MANUAL_START_GLOBAL_RE = /<!-- memex:start -->/g
const MANUAL_END_GLOBAL_RE = /<!-- memex:end -->/g
const HIGH_SURROGATE_RE = /[\uD800-\uDBFF]/
const TRAILING_HIGH_SURROGATE_RE = /[\uD800-\uDBFF]$/
const LOW_SURROGATE_RE = /[\uDC00-\uDFFF]/

/** MCP server value flags managed and overwritten on every adapter `init`. */
export const MANAGED_MCP_VALUE_FLAGS = new Set([
  '--root',
  '--agent',
  '--model',
  '--levels',
  '--session',
  '--cwd',
])

/** User-tuned MCP server value flags preserved across adapter re-initializations. */
export const PRESERVED_MCP_VALUE_FLAGS = new Set([
  '--capacity',
  '--session-capacity',
  '--max-outstanding',
  '--queue-limit',
  '--request-deadline-ms',
])

/** Parse comma-separated `--levels` into canonical `l2`/`l3` tokens. */
export function parseAdapterLevels(rawLevels) {
  return String(rawLevels ?? '')
    .split(',')
    .map((level) => level.trim())
    .filter((level) => level === 'l2' || level === 'l3')
}

/**
 * Merge newly generated managed MCP server arguments with an existing entry's
 * `args`, preserving user capacity/queue flags, custom boolean flags, and
 * unspecified tri-state feature toggles.
 */
export function mergeManagedMcpArgs(baseArgs, previousArgs, options = {}) {
  const { evidenceSearch, evidenceVerify, contextTools } = options ?? {}
  let prevSearch = false
  let prevVerify = false
  let prevContext = false
  const extraTokens = []
  const extraKv = new Map()
  const extraBool = new Set()

  if (Array.isArray(previousArgs)) {
    for (let i = 0; i < previousArgs.length; i += 1) {
      const tok = previousArgs[i]
      if (typeof tok !== 'string') continue
      if (i === 0 || tok.replaceAll('\\', '/').includes('memex-mcp/bin/server.mjs')) continue
      if (tok === '--evidence-search') prevSearch = true
      else if (tok === '--no-evidence-search') prevSearch = false
      else if (tok === '--evidence-verify') prevVerify = true
      else if (tok === '--no-evidence-verify') prevVerify = false
      else if (tok === '--context-tools') prevContext = true
      else if (tok === '--no-context-tools') prevContext = false
      else if (MANAGED_MCP_VALUE_FLAGS.has(tok)) {
        i += 1
      } else if (PRESERVED_MCP_VALUE_FLAGS.has(tok)) {
        if (i + 1 < previousArgs.length && previousArgs[i + 1] !== undefined && previousArgs[i + 1] !== null) {
          extraKv.set(tok, String(previousArgs[i + 1]))
        }
        i += 1
      } else if (!extraBool.has(tok)) {
        extraBool.add(tok)
        extraTokens.push(tok)
      }
    }
  }

  const out = Array.isArray(baseArgs) ? [...baseArgs] : []
  for (const [key, value] of extraKv.entries()) out.push(key, value)
  for (const tok of extraTokens) out.push(tok)
  const useSearch = Boolean(evidenceSearch ?? prevSearch)
  const useVerify = Boolean(evidenceVerify ?? prevVerify)
  const useContext = Boolean(contextTools ?? prevContext)
  if (useSearch) out.push('--evidence-search')
  if (useVerify) out.push('--evidence-verify')
  if (useContext) out.push('--context-tools')
  return {
    args: out,
    evidenceSearch: useSearch,
    evidenceVerify: useVerify,
    contextTools: useContext,
  }
}

/** Wrap a rendered memory manual in `<!-- memex:start --> ... <!-- memex:end -->`. */
export function formatMarkedManualSection(manualText) {
  return `${MANUAL_START_MARKER}\n${String(manualText ?? '')}\n${MANUAL_END_MARKER}`
}

/**
 * Idempotently insert or replace the marked manual block inside `CLAUDE.md` or
 * `AGENTS.md`, strictly rejecting isolated, reversed, or duplicate markers.
 */
export function upsertMarkedManualSection(existingText, manualText, labelPath = 'manual') {
  const existing = String(existingText ?? '')
  const section = formatMarkedManualSection(manualText)
  const starts = existing.match(MANUAL_START_GLOBAL_RE) ?? []
  const ends = existing.match(MANUAL_END_GLOBAL_RE) ?? []
  if (
    starts.length !== ends.length
    || starts.length > 1
    || (starts.length === 1 && !MANUAL_SECTION_RE.test(existing))
  ) {
    const prefix = labelPath ? `${labelPath}: ` : ''
    throw new Error(`${prefix}incomplete or duplicate memex manual markers`)
  }
  if (starts.length === 1) {
    return existing.replace(MANUAL_SECTION_RE, () => section)
  }
  return existing
    ? `${existing}${existing.endsWith('\n') ? '' : '\n'}\n${section}\n`
    : `${section}\n`
}

/**
 * Read a JSON object configuration file, returning `fallback` when `filePath`
 * does not exist, and failing fast on dangling symlinks, syntax errors, or
 * non-object JSON values (`null`, arrays, primitives).
 */
export function readJsonObjectOrFallback(filePath, fallback) {
  let info
  try {
    info = lstatSync(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw new Error(`cannot read configuration ${filePath}: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    const target = info.isSymbolicLink() ? realpathSync(filePath) : filePath
    const value = JSON.parse(readFileSync(target, 'utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('expected a JSON object')
    }
    return value
  } catch (error) {
    throw new Error(`cannot read configuration ${filePath}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Atomically write 2-space formatted JSON with trailing newline via `writeAtomicFileSync`. */
export function writeJsonAtomicSync(filePath, value, options) {
  writeAtomicFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, {
    tmpPrefix: '.memex-init',
    ...options,
  })
}

/**
 * Read UTF-8 text or return `''` on `ENOENT`; validates symlinks with
 * `realpathSync` first so dangling symlinks throw as required by init fault contracts.
 */
export function readTextFollowSymlinkOrEmpty(filePath) {
  let info
  try {
    info = lstatSync(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT') return ''
    throw error
  }
  const target = info.isSymbolicLink() ? realpathSync(filePath) : filePath
  return readFileSync(target, 'utf8')
}

/**
 * Split `text` into chunks of `<= maxChunkUnits` UTF-16 code units, backing off
 * 1 code unit if a boundary lands on a high surrogate (`U+D800..U+DBFF`).
 * Empty input returns `['']`.
 */
export function splitUtf16SurrogateSafe(text, maxChunkUnits) {
  if (!Number.isInteger(maxChunkUnits) || maxChunkUnits <= 0) {
    throw new RangeError('maxChunkUnits must be a positive integer')
  }
  const source = String(text ?? '')
  if (source.length === 0) return ['']
  const parts = []
  for (let start = 0; start < source.length;) {
    let end = Math.min(start + maxChunkUnits, source.length)
    if (end < source.length && HIGH_SURROGATE_RE.test(source[end - 1])) {
      if (end - 1 === start && LOW_SURROGATE_RE.test(source[end])) {
        throw new RangeError('maxChunkUnits must be at least 2 to preserve UTF-16 surrogate pairs')
      }
      if (end > start + 1) end -= 1
    }
    parts.push(source.slice(start, end))
    start = end
  }
  return parts
}

/**
 * Clip `text` and append `suffix` when `text.length > maxTotalUnits - suffix.length`,
 * backing off 1 code unit if the prefix cut ends on a high surrogate.
 */
export function clipUtf16WithSuffix(text, maxTotalUnits, suffix = '') {
  const source = String(text ?? '')
  const tail = String(suffix ?? '')
  if (!Number.isInteger(maxTotalUnits) || maxTotalUnits < tail.length) {
    throw new RangeError('maxTotalUnits must be an integer greater than or equal to suffix.length')
  }
  const maxPrefixUnits = maxTotalUnits - tail.length
  if (source.length <= maxPrefixUnits) return source
  let prefix = source.slice(0, maxPrefixUnits)
  if (TRAILING_HIGH_SURROGATE_RE.test(prefix)) {
    prefix = prefix.slice(0, -1)
  }
  return `${prefix}${tail}`
}
