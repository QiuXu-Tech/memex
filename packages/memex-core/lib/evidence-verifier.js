/**
 * Opt-in unscoped evidence verification and abstention layer (v0.67 contract: T04 + T05).
 *
 * Separates candidate retrieval ("records lexically related to the query") from
 * evidence acceptance ("opened record verifies entity identity, scope, validity,
 * completeness, attribute-value support, and bounded active conflict checks").
 *
 * @module @qiuxu/memex-core/evidence-verifier
 */
import { estimateTokens, memoryQueryTerms, normalizeEvidenceTimestamp } from '../index.js'
import { EVIDENCE_VERIFY_MODES, normalizeEvidenceQuery } from './evidence-query.js'
import { createEvidenceReader } from './evidence-reader.js'

export { EVIDENCE_VERIFY_MODES }

export const EVIDENCE_VERIFICATION_STATUSES = Object.freeze([
  'supported',
  'ambiguous',
  'insufficient',
  'stale',
])

const MAX_ACTIVE_BODY_READS = 3
const MAX_PROMISING_HEADER_READS = 12
const MAX_ENTITY_RESCUE_ROWS = 16
const MAX_STALE_PROBE_ROWS = 8
export const MAX_CONFLICT_PROBE_ROWS = 32
const PREPARED_CACHE = new WeakMap()

function prepareCached(db, sql) {
  let map = PREPARED_CACHE.get(db)
  if (map === undefined) {
    map = new Map()
    PREPARED_CACHE.set(db, map)
  }
  let stmt = map.get(sql)
  if (stmt === undefined) {
    stmt = db.prepare(sql)
    if (map.size >= 32) map.delete(map.keys().next().value)
    map.set(sql, stmt)
  }
  return stmt
}

const EN_LEADING_SCAFFOLD = new Set([
  'what', 'where', 'when', 'which', 'who', 'whom', 'whose', 'why', 'how',
  'find', 'show', 'check', 'verify', 'confirm', 'get', 'read', 'tell', 'give',
  'list', 'report', 'lookup', 'search', 'locate', 'describe', 'explain',
  'does', 'did', 'do', 'is', 'are', 'was', 'were', 'has', 'have', 'had',
  'can', 'could', 'should', 'would', 'will', 'please', 'for', 'in', 'on',
  'at', 'from', 'to', 'of', 'by', 'with', 'about', 'under', 'after', 'before',
  'during', 'the', 'a', 'an', 'our', 'current', 'latest', 'active', 'actual',
])

const EN_SCAFFOLD_WORDS = new Set([
  ...EN_LEADING_SCAFFOLD,
  'that', 'this', 'these', 'those', 'there', 'their', 'them', 'they', 'it', 'its',
  'we', 'us', 'you', 'your', 'be', 'been', 'being', 'as', 'or', 'and', 'if', 'whether',
  'into', 'over', 'between', 'across', 'through', 'within', 'without', 'still',
  'used', 'using', 'uses', 'use', 'set', 'configured', 'recorded', 'documented',
  'stated', 'specified', 'defined', 'available', 'applicable', 'assigned', 'value',
  'values', 'detail', 'details', 'info', 'information', 'many', 'much', 'long',
])

// Note: bare '摘要' is intentionally excluded from checksum synonyms because card summaries
// routinely use '摘要' in the sense of "abstract/summary" rather than cryptographic digest.
const PREDICATE_SYNONYM_GROUPS = [
  ['sign', 'signed', 'signing', 'signature', 'signatures', 'seal', 'stamp', 'witness', '签署', '签名', '签章', '封印'],
  ['waive', 'waived', 'waiver', 'exemption', '豁免', '免除'],
  ['approve', 'approved', 'approval', 'authorize', 'authorized', 'authorization', 'grant', 'granted', 'permit', 'allowance', '批准', '审批', '授权', '许可', '准许'],
  ['timeout', 'timeouts', 'ttl', 'hold', 'deadline', 'duration', 'interval', 'window', 'retention', '超时', '时限', '有效期', '窗口', '保持时间', '保留期'],
  ['port', 'ports', 'listen', 'listening', 'endpoint', 'socket', '端口', '监听'],
  ['limit', 'limits', 'cap', 'ceiling', 'threshold', 'max', 'maximum', '上限', '阈值', '限额', '最大'],
  ['quota', 'quotas', 'budget', '配额', '额度'],
  ['retry', 'retries', 'backoff', 'attempt', 'attempts', '重试', '退避'],
  ['checksum', 'digest', 'hash', 'sha256', 'integrity', '校验和', '哈希', '哈希摘要', '消息摘要'],
  ['version', 'revision', 'release', 'tag', 'commit', '版本', '修订'],
  ['recover', 'recovered', 'recovery', 'restore', 'restored', 'failover', '恢复', '回滚', '容灾'],
  ['rollback', 'revert', 'fallback', '回退', '回滚', '降级'],
  ['export', 'exported', 'exporter', 'dump', '导出'],
  ['intake', 'ingest', 'ingestion', 'import', '接入', '导入', '入库'],
  ['continuity', 'ledger', 'register', 'journal', 'manifest', 'catalog', '台账', '账本', '登记册', '清单'],
  ['checkpoint', 'checkpoints', 'handoff', 'milestone', '检查点', '交接'],
  ['contract', 'agreement', 'policy', 'protocol', '合同', '协议', '策略', '规范'],
  ['owner', 'maintainer', 'lead', 'steward', 'operator', '负责人', '维护者', '值班'],
  ['token', 'secret', 'credential', 'key', 'certificate', '令牌', '密钥', '凭据', '证书'],
  ['status', 'state', 'outcome', 'result', 'receipt', 'ticket', '状态', '结果', '回执', '工单'],
  ['confirm', 'confirmed', 'confirmation', 'verified', 'verification', 'ack', 'acknowledgment', '确认', '核验', '回执确认'],
  ['maintenance', 'upkeep', 'servicing', '维护', '检修'],
  ['encrypt', 'encrypted', 'encryption', 'cipher', 'tls', 'mtls', '加密'],
  ['backup', 'snapshot', 'archive', '备份', '快照', '归档'],
  ['rate', 'throttle', 'qps', 'rps', 'throughput', '限流', '吞吐', '速率'],
  ['queue', 'buffer', 'backlog', 'drain', '队列', '积压'],
  ['lease', 'lock', 'fencing', '租约', '锁'],
]

const TERM_TO_GROUP = new Map()
const TERM_TO_GROUP_ID = new Map()
PREDICATE_SYNONYM_GROUPS.forEach((group, idx) => {
  for (const word of group) {
    const lower = word.toLowerCase()
    TERM_TO_GROUP.set(lower, group)
    TERM_TO_GROUP_ID.set(lower, `grp_${idx}`)
  }
})

const NUMERIC_OR_CODE_GROUP_IDS = new Set(
  ['timeout', 'port', 'limit', 'quota', 'retry', 'checksum', 'version', 'rate']
    .map((w) => TERM_TO_GROUP_ID.get(w))
    .filter(Boolean),
)

const CJK_TRAILING_PREDICATES = [
  '签名', '签署', '豁免', '授权', '审批', '批准', '确认', '合同', '协议', '台账', '账本',
  '登记册', '检查点', '配置', '端口', '超时', '时限', '阈值', '上限', '限额', '配额',
  '状态', '版本', '回执', '工单', '证书', '令牌', '密钥', '校验和', '哈希', '负责人',
  '维护者', '记录', '日志', '策略', '规范', '限流', '重试', '退避', '租约', '备份',
  '保留期', '恢复', '回滚', '导出', '加密', '归档', '快照', '队列', '连接', '监听',
]

const CJK_QUESTION_TAILS = /(?:是多少|是什么|为多少|有哪些|是否已|是否|有无|怎么|如何|多少|吗|呢|？|\?)+$/u
const CJK_TEMPORAL_MODIFIERS = /(?:当前|目前|最新|现行|历史)+$/u

const ENV_EXCLUSIVE_RULES = [
  {
    queryPattern: /\b(?:production|prod)\b|生产环境|生产集群|线上环境/iu,
    contradictPattern: /\b(?:staging[- ]only|sandbox[- ]only|dev[- ]only|test[- ]only|non-production|not\s+(?:applicable|valid|approved)\s+for\s+production|do\s+not\s+(?:use|apply)\s+in\s+production)\b|仅限(?:测试|预发|沙箱|开发)环境|非生产环境|严禁用于生产|不适用于生产/iu,
  },
  {
    queryPattern: /\bstaging\b|预发环境/iu,
    contradictPattern: /\b(?:sandbox[- ]only|dev[- ]only|not\s+applicable\s+to\s+staging)\b|仅限(?:开发|沙箱)环境|不适用于预发/iu,
  },
]

const TRUNCATION_PATTERNS = [
  /\[(?:truncated|incomplete(?:\s+record)?|corrupted|partial\s+capture)\]/i,
  /\.\.\.\s*\((?:log\s+)?truncated\b/i,
  /…\s*\((?:log\s+)?truncated\b/i,
  /\bREDACTED_INCOMPLETE\b/,
  /<\s*(?:missing|truncated|incomplete)\s*>/i,
  /\[(?:日志截断|记录不完整|数据残缺|未完整采集|内容截断)\]/u,
]

const MENTION_ONLY_DISCLAIMERS = [
  /\brelated\s+local\s+review\s+only\b/i,
  /\bcross-check\s+their\s+terminology\b/i,
  /\bmention(?:ed)?\s+for\s+terminology\s+reference\s+only\b/i,
  /\bno\s+signed\s+copy\s+(?:is\s+)?on\s+file\b/i,
  /\bpending\s+signature\s*[—–-]\s*not\s+yet\s+signed\b/i,
  /\bdraft\s+discussion\s+only\s*[,;—–-]\s*not\s+(?:approved|authoritative|enforced)\b/i,
  /\bnot\s+recorded\s+in\s+this\s+(?:archive|workspace|ledger)\b/i,
  /\bplaceholder\s+reference\s+only\s*[,;—–-]\s*see\s+external\b/i,
  /仅作术语对照/u,
  /仅供参考[，,；;—–-]*不构成(?:正式|有效)?(?:授权|依据|签署)/u,
  /尚未(?:完成)?(?:正式)?(?:签署|审批|批准)/u,
  /未归档正式(?:文本|副本|回执)/u,
  /草案讨论稿[，,；;—–-]*未经批准/u,
]

const NEGATED_OR_UNMET_PATTERNS = [
  /\b(?:is|was|are|were)\s+not\s+(?:generated|configured|enabled|bound|assigned|defined|set|supported)\b/i,
  /\bwithout\s+(?:a|any)\s+(?:bound|configured|assigned|valid|active)\b/i,
  /\bonly\s+if\s+[^.\n]{1,100}(?:currently\s+(?:disabled|false|off|inactive)|prerequisite\s+not\s+met)\b/i,
  /\bprerequisite\s+not\s+met\b/i,
  /\bwas\s+previously\s+[^.\n]{1,80}before\s+(?:deprecation|decommissioning)[^.\n]{0,80}not\s+defined\s+here\b/i,
  /(?:尚未生成|未生成|未配置|未设置|未绑定|无校验和|不生成校验和)/u,
  /仅当[^。\n]{1,60}(?:当前未启用|当前未满足|尚未开启)/u,
  /早期曾设为[^。\n]{1,40}(?:现已废止|未定义现行值)/u,
]

const REVOCATION_PATTERNS = [
  /\b(?:authorization|waiver|grant|token|certificate|approval|allowance|contract|key)\s+(?:was\s+|has\s+been\s+|is\s+)?(?:revoked|withdrawn|rescinded|invalidated|terminated)\b/i,
  /\bstatus\s*[:=]\s*["']?(?:revoked|withdrawn|rescinded|expired)\b/i,
  /(?:授权|豁免|审批|证书|令牌|密钥|许可|协议)已(?:撤销|作废|收回|吊销|终止)/u,
  /状态\s*[:=：]\s*(?:已撤销|已作废|已收回|已过期失效)/u,
]

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

const BOUNDARY_REGEX_CACHE = new Map()
const PREFIX_REGEX_CACHE = new Map()

function getBoundaryRegex(lowerTerm) {
  let re = BOUNDARY_REGEX_CACHE.get(lowerTerm)
  if (re === undefined) {
    if (BOUNDARY_REGEX_CACHE.size >= 512) BOUNDARY_REGEX_CACHE.clear()
    re = new RegExp(`(?<![a-z0-9_.-])${escapeRegex(lowerTerm)}(?![a-z0-9_.-])`, 'i')
    BOUNDARY_REGEX_CACHE.set(lowerTerm, re)
  }
  return re
}

function hasExactTokenBoundary(lowerText, lowerTerm) {
  if (!lowerTerm || !lowerText.includes(lowerTerm)) return false
  if (/^[a-z0-9][a-z0-9_.:/-]*$/.test(lowerTerm)) {
    return getBoundaryRegex(lowerTerm).test(lowerText)
  }
  return true
}

function matchesMorphological(lowerText, lowerTerm) {
  if (hasExactTokenBoundary(lowerText, lowerTerm)) return true
  const group = TERM_TO_GROUP.get(lowerTerm)
  if (group && group.some((syn) => hasExactTokenBoundary(lowerText, syn.toLowerCase()))) return true
  if (/^[a-z]{5,}$/.test(lowerTerm)) {
    const stem = lowerTerm.endsWith('ies')
      ? lowerTerm.slice(0, -3) + 'y'
      : lowerTerm.endsWith('es') && lowerTerm.length >= 6
        ? lowerTerm.slice(0, -2)
        : lowerTerm.endsWith('s')
          ? lowerTerm.slice(0, -1)
          : lowerTerm.slice(0, Math.max(5, lowerTerm.length - 2))
    if (hasExactTokenBoundary(lowerText, stem)) return true
    const prefix = lowerTerm.slice(0, Math.max(5, Math.ceil(lowerTerm.length * 0.75)))
    if (!lowerText.includes(prefix)) return false
    let prefRe = PREFIX_REGEX_CACHE.get(prefix)
    if (prefRe === undefined) {
      if (PREFIX_REGEX_CACHE.size >= 256) PREFIX_REGEX_CACHE.clear()
      prefRe = new RegExp(`(?<![a-z0-9])${escapeRegex(prefix)}[a-z]{0,4}(?![a-z0-9])`, 'i')
      PREFIX_REGEX_CACHE.set(prefix, prefRe)
    }
    return prefRe.test(lowerText)
  }
  return false
}

function groupKeyOfPredicate(term) {
  return TERM_TO_GROUP_ID.get(term.toLowerCase()) ?? `lit_${term.toLowerCase()}`
}

export function analyzeEvidenceQuery(rawQuery) {
  const source = String(rawQuery ?? '').trim()
  const quotes = []
  let stripped = source
  for (const match of source.matchAll(/(?:"([^"\n]{2,160})"|“([^”\n]{2,160})”|「([^」\n]{2,160})」)/gu)) {
    const phrase = (match[1] ?? match[2] ?? match[3] ?? '').trim()
    if (phrase.length >= 2) quotes.push(phrase.toLowerCase())
    stripped = stripped.replace(match[0], ' ')
  }

  const anchors = []
  const anchorSeen = new Set()
  const anchorComponentWords = new Set()
  const pushAnchor = (raw) => {
    const clean = raw.replace(/^[.:/-]+|[.:/-]+$/g, '').toLowerCase()
    if (clean.length < 2 || anchorSeen.has(clean)) return
    anchorSeen.add(clean)
    anchors.push(clean)
    for (const part of clean.split(/[-_./:]+/)) {
      if (part) anchorComponentWords.add(part)
    }
  }

  let withoutCompoundAnchors = stripped
  for (const match of stripped.matchAll(/[A-Za-z0-9]+(?:[-_./:][A-Za-z0-9]+)+/g)) {
    const tok = match[0].toLowerCase()
    const parts = tok.split(/[-_./:]/).filter(Boolean)
    const hasDigit = /[0-9]/.test(tok)
    if (!hasDigit && parts.length >= 2 && parts.every((p) => TERM_TO_GROUP.has(p) || EN_SCAFFOLD_WORDS.has(p))) {
      continue
    }
    pushAnchor(tok)
    withoutCompoundAnchors = withoutCompoundAnchors.replace(match[0], ' ')
  }

  for (const match of withoutCompoundAnchors.matchAll(/[A-Za-z0-9\u4e00-\u9fff]*[0-9][A-Za-z0-9]*/gu)) {
    const tok = match[0]
    const cjkSplit = tok.match(/^([\u4e00-\u9fff]+)([A-Za-z0-9]+)$/u)
    const asciiPart = cjkSplit ? cjkSplit[2] : (!/[\u4e00-\u9fff]/u.test(tok) ? tok : '')
    if (asciiPart) {
      pushAnchor(asciiPart)
      withoutCompoundAnchors = withoutCompoundAnchors.replace(asciiPart, ' ')
    }
  }

  const entities = []
  const entityWordSet = new Set()
  const tokens = withoutCompoundAnchors.split(/\s+/).filter(Boolean)
  let currentSpan = []
  const flushSpan = () => {
    while (currentSpan.length > 0 && EN_LEADING_SCAFFOLD.has(currentSpan[0].toLowerCase())) {
      currentSpan.shift()
    }
    if (currentSpan.length > 0) {
      const phrase = currentSpan.join(' ')
      entities.push({
        phrase: phrase.toLowerCase(),
        tokens: currentSpan.map((w) => w.toLowerCase()),
        kind: 'en_proper',
      })
      for (const w of currentSpan) entityWordSet.add(w.toLowerCase())
    }
    currentSpan = []
  }
  tokens.forEach((rawTok, idx) => {
    const clean = rawTok.replace(/^[^A-Za-z0-9']+|[^A-Za-z0-9'-]+$/g, '').replace(/'s$/i, '')
    const isCapitalized = /^[A-Z][a-zA-Z0-9-]{1,}$/.test(clean)
    if (isCapitalized && !(idx === 0 && EN_LEADING_SCAFFOLD.has(clean.toLowerCase()))) {
      currentSpan.push(clean)
    } else {
      flushSpan()
    }
  })
  flushSpan()

  const subjectTerms = []
  const predicateTerms = []
  const headPredicates = []

  for (const match of withoutCompoundAnchors.matchAll(/[A-Za-z]{3,}/g)) {
    const word = match[0].toLowerCase()
    if (EN_SCAFFOLD_WORDS.has(word) || anchorSeen.has(word) || anchorComponentWords.has(word)) continue
    if (entityWordSet.has(word)) continue
    if (TERM_TO_GROUP.has(word)) {
      if (!predicateTerms.includes(word)) predicateTerms.push(word)
    } else if (!subjectTerms.includes(word)) {
      subjectTerms.push(word)
    }
  }

  // English head attribute: final predicate in "what is the <... attr> for/of <Entity>" or trailing predicate term
  const enForMatch = withoutCompoundAnchors.match(/\b(?:what|which)\s+(?:is|are|was)\s+(?:the\s+)?([^?]+?)\s+(?:for|of|in|on)\b/i)
  if (enForMatch) {
    const headWords = [...enForMatch[1].matchAll(/[A-Za-z]{3,}/g)]
      .map((m) => m[0].toLowerCase())
      .filter((w) => TERM_TO_GROUP.has(w) && !entityWordSet.has(w))
    if (headWords.length > 0) {
      headPredicates.push(headWords[headWords.length - 1])
    }
  } else if (predicateTerms.length > 0) {
    headPredicates.push(predicateTerms[predicateTerms.length - 1])
  }

  const isPureCjkPredicateChain = (text) => {
    let rem = text
    let strippedAny = true
    while (rem.length > 0 && strippedAny) {
      strippedAny = false
      for (const pred of CJK_TRAILING_PREDICATES) {
        if (rem.startsWith(pred)) {
          rem = rem.slice(pred.length).replace(CJK_TEMPORAL_MODIFIERS, '')
          strippedAny = true
          break
        }
      }
    }
    return rem.length === 0
  }

  const cleanedCjkSource = stripped.replace(CJK_QUESTION_TAILS, '')
  const cjkSubjectAlreadyFound = () => entities.some((e) => e.kind === 'cjk_subject')
  for (const runMatch of cleanedCjkSource.matchAll(/[\u4e00-\u9fff]{2,24}/gu)) {
    const run = runMatch[0].replace(/^(?:下的|下|的)/u, '')
    if (run.length < 2) continue
    const deSplit = run.split(/(?:的|关于|对于|针对)/u).map((s) => s.trim()).filter((s) => s.length >= 2)
    if (deSplit.length >= 1) {
      let candidateEntity = ''
      if (!cjkSubjectAlreadyFound() && !isPureCjkPredicateChain(deSplit[0])) {
        candidateEntity = deSplit[0]
          .replace(/^(?:请问|查询|查看|核实|确认|获取|读取|告诉我|我们|当前|最新|目前|现行)/u, '')
          .replace(/(?:在|于)$/u, '')
          .replace(/在?(?:生产环境|测试环境|预发环境|线上环境|沙箱环境)$/u, '')
          .replace(CJK_TEMPORAL_MODIFIERS, '')
        let changed = true
        while (changed && candidateEntity.length > 4) {
          changed = false
          for (const pred of CJK_TRAILING_PREDICATES) {
            if (candidateEntity.length - pred.length >= 4 && candidateEntity.endsWith(pred)) {
              candidateEntity = candidateEntity.slice(0, -pred.length).replace(CJK_TEMPORAL_MODIFIERS, '')
              changed = true
            }
          }
        }
        if (isPureCjkPredicateChain(candidateEntity)) candidateEntity = ''
        if (candidateEntity.length >= 2 && !CJK_TRAILING_PREDICATES.includes(candidateEntity)) {
          entities.push({
            phrase: candidateEntity,
            tokens: [candidateEntity],
            kind: 'cjk_subject',
          })
        }
      }
      const remainderText = candidateEntity
        ? (deSplit.length >= 2 ? `${deSplit[0].replace(candidateEntity, ' ')} ${deSplit.slice(1).join(' ')}` : run.replace(candidateEntity, ' '))
        : run
      for (const pred of CJK_TRAILING_PREDICATES) {
        if (remainderText.includes(pred) && !predicateTerms.includes(pred)) {
          predicateTerms.push(pred)
        }
      }
      const tailAttrSeg = deSplit[deSplit.length - 1]
      const tailPreds = CJK_TRAILING_PREDICATES
        .filter((pred) => remainderText.includes(pred) && tailAttrSeg.includes(pred))
        .sort((a, b) => (tailAttrSeg.lastIndexOf(a) + a.length) - (tailAttrSeg.lastIndexOf(b) + b.length))
      if (tailPreds.length > 0) {
        const lastTail = tailPreds[tailPreds.length - 1]
        if (!headPredicates.includes(lastTail)) headPredicates.push(lastTail)
      }
    }
  }

  // Fallback CJK predicate scan if no entity consumed the run
  if (predicateTerms.length === 0) {
    for (const pred of CJK_TRAILING_PREDICATES) {
      if (cleanedCjkSource.includes(pred) && !entities.some((e) => e.phrase === pred)) {
        predicateTerms.push(pred)
      }
    }
  }
  if (headPredicates.length === 0 && predicateTerms.length > 0) {
    headPredicates.push(predicateTerms[predicateTerms.length - 1])
  }

  // Deduplicate predicates into distinct concept groups
  const groupMap = new Map()
  for (const term of predicateTerms) {
    const gk = groupKeyOfPredicate(term)
    if (!groupMap.has(gk)) groupMap.set(gk, [])
    groupMap.get(gk).push(term)
  }
  const predicateGroups = [...groupMap.entries()].map(([groupId, terms]) => ({ groupId, terms }))
  const headGroupIds = [...new Set(headPredicates.map(groupKeyOfPredicate))]

  const valueSeeking = /(?:是多少|为多少|\bwhat\s+(?:is|are|was)\b|\bhow\s+(?:many|much|long)\b)/iu.test(source)
    || headGroupIds.some((gid) => NUMERIC_OR_CODE_GROUP_IDS.has(gid))

  return {
    raw: source,
    quotes,
    anchors,
    entities,
    subjectTerms,
    predicateTerms,
    predicateGroups,
    headPredicates,
    headGroupIds,
    valueSeeking,
    fallbackTerms: memoryQueryTerms(source, 12).map((t) => t.toLowerCase()),
  }
}

function parseStructuredReceipt(body) {
  const trimmed = String(body ?? '').trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null
  try {
    const parsed = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function cutoffEvidenceProblem(card, body, cutoff) {
  if (cutoff === undefined) return null
  const observed = normalizeEvidenceTimestamp(card?.provenance?.evidence?.observedAt)
  if (observed === undefined || observed > cutoff) return 'observation_outside_cutoff'
  if (!String(body ?? '').trim()) return 'original_body_missing'
  const originalObservedAt = parseStructuredReceipt(body)?.observedAt
  if (originalObservedAt !== undefined && normalizeEvidenceTimestamp(originalObservedAt, true) !== observed) {
    return 'observation_time_conflict'
  }
  return null
}

function isRecordIncomplete(card, body) {
  if (card?.provenance?.incomplete === true || card?.provenance?.truncated === true) return true
  const text = `${card?.title ?? ''}\n${card?.summary ?? ''}\n${body ?? ''}`
  if (TRUNCATION_PATTERNS.some((re) => re.test(text))) return true
  const receipt = parseStructuredReceipt(body)
  if (receipt) {
    if (receipt.complete === false || receipt.truncated === true) return true
    if (receipt.status === 'unknown') return true
    if (receipt.type === 'test_result' && receipt.status === 'passed' && (!Number.isSafeInteger(receipt.exitCode) || receipt.executed === false)) {
      return true
    }
  }
  const trimmed = String(body ?? '').trim()
  if (trimmed.startsWith('{') && !trimmed.endsWith('}')) return true
  return false
}

function evaluateTemporalAndRevocation(card, body, asOfMs, explicitAsOf) {
  if (card?.status === 'superseded') return { state: 'stale', reason: 'superseded_only' }
  const ev = card?.provenance?.evidence
  if (card?.provenance?.revoked === true || ev?.revoked === true) {
    const revTime = typeof ev?.revokedAt === 'string' ? Date.parse(ev.revokedAt) : NaN
    if (!Number.isFinite(revTime) || revTime <= asOfMs) {
      return { state: 'stale', reason: 'revoked_evidence' }
    }
  }
  const receipt = parseStructuredReceipt(body)
  if (receipt && (receipt.status === 'revoked' || receipt.status === 'withdrawn' || receipt.status === 'rescinded')) {
    return { state: 'stale', reason: 'revoked_evidence' }
  }
  const fullText = `${card?.title ?? ''}\n${card?.summary ?? ''}\n${body ?? ''}`
  if (REVOCATION_PATTERNS.some((re) => re.test(fullText))) {
    return { state: 'stale', reason: 'revoked_evidence' }
  }
  if (typeof ev?.observedAt === 'string') {
    const obsMs = Date.parse(ev.observedAt)
    if (Number.isFinite(obsMs) && obsMs > asOfMs) {
      return { state: 'not_effective_yet', reason: 'not_yet_observed_at_as_of' }
    }
  } else if (explicitAsOf && typeof card?.createdAt === 'number' && card.createdAt > asOfMs + 1000) {
    return { state: 'not_effective_yet', reason: 'insufficient_historical_timestamp' }
  }
  if (typeof ev?.validUntil === 'string') {
    const expiry = Date.parse(ev.validUntil)
    if (Number.isFinite(expiry) && expiry <= asOfMs) return { state: 'stale', reason: 'expired_evidence' }
  }
  if (receipt && typeof receipt.expiresAt === 'string') {
    const exp = Date.parse(receipt.expiresAt)
    if (Number.isFinite(exp) && exp <= asOfMs) return { state: 'stale', reason: 'expired_evidence' }
  }
  return { state: 'valid', reason: null }
}

function checkEntityAndScope(card, body, parsed, normalizedQuery) {
  if (!normalizedQuery.matchesCardFilter(card)) {
    return { ok: false, reason: 'scope_or_version_mismatch' }
  }

  const fullText = `${card?.id ?? ''}\n${card?.title ?? ''}\n${card?.summary ?? ''}\n${card?.useWhen ?? ''}\n${body ?? ''}`
  const lower = fullText.toLowerCase()

  for (const rule of ENV_EXCLUSIVE_RULES) {
    if (rule.queryPattern.test(parsed.raw) && rule.contradictPattern.test(fullText)) {
      return { ok: false, reason: 'scope_or_version_mismatch' }
    }
  }

  for (const quote of parsed.quotes) {
    if (!lower.includes(quote)) return { ok: false, reason: 'missing_quoted_literal' }
  }

  for (const anchor of parsed.anchors) {
    if (!hasExactTokenBoundary(lower, anchor)) {
      const partial = lower.includes(anchor) || anchor.split(/[-_./:]/).some((part) => part.length >= 3 && lower.includes(part))
      return { ok: false, reason: partial ? 'near_name_mismatch' : 'missing_entity' }
    }
  }

  for (const ent of parsed.entities) {
    if (ent.kind === 'en_proper') {
      const allTokensPresent = ent.tokens.every((t) => hasExactTokenBoundary(lower, t))
      if (!allTokensPresent) {
        const anyTokenPresent = ent.tokens.some((t) => hasExactTokenBoundary(lower, t))
        return { ok: false, reason: anyTokenPresent ? 'near_name_mismatch' : 'missing_entity' }
      }
      if (ent.tokens.length >= 2) {
        const nearSpan = new RegExp(ent.tokens.map(escapeRegex).join('[\\s\\-_/:]{1,6}'), 'i')
        if (!nearSpan.test(lower)) return { ok: false, reason: 'near_name_mismatch' }
      }
    } else if (!lower.includes(ent.phrase)) {
      const prefix2 = ent.phrase.slice(0, 2)
      const suffix2 = ent.phrase.slice(-2)
      const nearCjk = (prefix2.length === 2 && lower.includes(prefix2)) || (suffix2.length === 2 && lower.includes(suffix2))
      return { ok: false, reason: nearCjk ? 'near_name_mismatch' : 'missing_entity' }
    }
  }

  if (parsed.subjectTerms.length > 0) {
    const matchedSubjects = parsed.subjectTerms.filter((t) => matchesMorphological(lower, t))
    if (matchedSubjects.length < parsed.subjectTerms.length) {
      return {
        ok: false,
        reason: matchedSubjects.length > 0 || parsed.entities.length > 0 ? 'near_name_mismatch' : 'missing_entity',
      }
    }
  }

  if (parsed.entities.length === 0 && parsed.anchors.length === 0 && parsed.quotes.length === 0 && parsed.subjectTerms.length === 0) {
    const matchedFallback = parsed.fallbackTerms.filter((t) => matchesMorphological(lower, t))
    if (matchedFallback.length === 0) return { ok: false, reason: 'missing_entity' }
  }

  return { ok: true, reason: null, fullText, lower }
}

function hasPredicateTopicCoverage(lower, parsed) {
  if (parsed.predicateGroups.length === 0) return true
  // Every head attribute concept group MUST be present in the candidate record!
  for (const headGid of parsed.headGroupIds) {
    const grp = parsed.predicateGroups.find((g) => g.groupId === headGid)
    if (grp && !grp.terms.some((term) => matchesMorphological(lower, term))) {
      return false
    }
  }
  const matchedGroups = parsed.predicateGroups.filter((g) =>
    g.terms.some((term) => matchesMorphological(lower, term)),
  )
  const required = parsed.predicateGroups.length <= 2
    ? parsed.predicateGroups.length
    : Math.ceil(parsed.predicateGroups.length * 0.75)
  return matchedGroups.length >= required
}

function stripTimestampsAndEntityAnchors(body, parsed) {
  let cleaned = String(body ?? '').replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, ' ')
  for (const anchor of parsed.anchors) {
    cleaned = cleaned.replace(new RegExp(escapeRegex(anchor), 'gi'), ' ')
  }
  for (const ent of parsed.entities) {
    cleaned = cleaned.replace(new RegExp(escapeRegex(ent.phrase), 'gi'), ' ')
  }
  return cleaned
}

function hasConcreteValueForHeadAttribute(body, parsed) {
  if (!parsed.valueSeeking) return true
  const needsNumericOrCode = parsed.headGroupIds.some((gid) => NUMERIC_OR_CODE_GROUP_IDS.has(gid))
  if (!needsNumericOrCode) return true
  const receipt = parseStructuredReceipt(body)
  if (receipt && receipt.value !== undefined && receipt.value !== null && String(receipt.value).trim() !== '') {
    return true
  }
  const cleaned = stripTimestampsAndEntityAnchors(body, parsed)
  return /\b[A-Z]{2,10}-[A-Z0-9-]{2,}\b|\b[a-f0-9]{12,64}\b|\b(?:v|rev-)\d+(?:\.\d+)*\b|\b\d+(?:\.\d+)?(?:\s*(?:ms|s|sec|seconds|m|min|minutes|h|hours|d|days|%|mb|gb|mib|gib|kib|bytes|attempts|requests))?\b/i.test(cleaned)
}

function extractValueSignature(body, parsed) {
  const receipt = parseStructuredReceipt(body)
  if (receipt && (receipt.value !== undefined || receipt.version !== undefined || receipt.status !== undefined)) {
    return JSON.stringify(['receipt', receipt.version ?? null, receipt.status ?? null, receipt.value ?? null])
  }
  const cleaned = stripTimestampsAndEntityAnchors(body, parsed)
  const codes = [...cleaned.matchAll(/\b(?:TOK|SEAL|AUTH|CERT|KEY|SHA)-[A-Z0-9-]+\b|\b[a-f0-9]{16,64}\b/gi)].map((m) => m[0].toLowerCase())
  if (codes.length > 0) return `code:${[...new Set(codes)].sort().join(',')}`
  const nums = [...cleaned.matchAll(/\b\d+(?:\.\d+)?(?:ms|s|m|h|d|%)?\b/gi)].map((m) => m[0].toLowerCase())
  if (nums.length > 0) return `num:${[...new Set(nums)].slice(0, 4).join(',')}`
  return null
}

function checkPredicatesAndCompleteness(card, body, parsed, fullText, lower) {
  if (!hasPredicateTopicCoverage(lower, parsed)) {
    return { ok: false, reason: 'partial_evidence' }
  }
  if (MENTION_ONLY_DISCLAIMERS.some((re) => re.test(fullText))) {
    return { ok: false, reason: 'partial_evidence' }
  }
  if (NEGATED_OR_UNMET_PATTERNS.some((re) => re.test(fullText))) {
    return { ok: false, reason: 'partial_evidence' }
  }
  if (isRecordIncomplete(card, body)) {
    return { ok: false, reason: 'truncated_or_incomplete' }
  }
  if (!hasConcreteValueForHeadAttribute(body, parsed)) {
    return { ok: false, reason: 'partial_evidence' }
  }
  return { ok: true, reason: null }
}

export function detectActiveConflict(supportedRecords, parsed = null) {
  for (const item of supportedRecords) {
    if (item.card?.provenance?.conflictUnresolved === true) {
      return { conflict: true, reason: 'unresolved_record_conflict', conflictIds: [item.card.id] }
    }
    const receipt = parseStructuredReceipt(item.body)
    if (receipt?.conflictUnresolved === true) {
      return { conflict: true, reason: 'unresolved_record_conflict', conflictIds: [item.card.id] }
    }
  }
  if (supportedRecords.length <= 1) return { conflict: false, reason: null, conflictIds: [] }

  const supersededIds = new Set()
  for (const item of supportedRecords) {
    const sup = item.card?.links?.supersedes
    if (Array.isArray(sup)) for (const id of sup) supersededIds.add(String(id))
    else if (typeof sup === 'string' && sup) supersededIds.add(sup)
  }
  const active = supportedRecords.filter((item) => !supersededIds.has(item.card.id))
  if (active.length <= 1) return { conflict: false, reason: null, conflictIds: [] }

  const bySource = new Map()
  for (const item of active) {
    const src = item.card?.provenance?.evidence?.source
    const ver = item.card?.provenance?.evidence?.version
    if (src && ver) {
      const entries = bySource.get(src) ?? []
      entries.push({ ver, bodyNorm: String(item.body ?? '').trim() })
      bySource.set(src, entries)
      const distinctVers = new Set(entries.map((e) => e.ver))
      const distinctBodies = new Set(entries.map((e) => e.bodyNorm))
      if (distinctVers.size > 1 && distinctBodies.size > 1) {
        return { conflict: true, reason: 'conflicting_active_records', conflictIds: active.map((a) => a.card.id) }
      }
    }
  }

  if (parsed) {
    const valSigs = new Set()
    for (const item of active) {
      const sig = extractValueSignature(item.body, parsed)
      if (sig !== null) valSigs.add(sig)
    }
    if (valSigs.size > 1) {
      return { conflict: true, reason: 'conflicting_active_records', conflictIds: active.map((a) => a.card.id) }
    }
  } else {
    const receipts = active.map((item) => parseStructuredReceipt(item.body)).filter(Boolean)
    if (receipts.length >= 2) {
      const signatures = new Set(receipts.map((r) => JSON.stringify([r.version ?? null, r.status ?? null, r.value ?? null])))
      if (signatures.size > 1) {
        return { conflict: true, reason: 'conflicting_active_records', conflictIds: active.map((a) => a.card.id) }
      }
    }
  }
  return { conflict: false, reason: null, conflictIds: [] }
}

export function verifySearchEvidence({ store, visibility, request, normalizedQuery, allowEvalModes = false, hits, reader: externalReader }) {
  const q = normalizedQuery ?? normalizeEvidenceQuery({ ...request, verifyEvidence: true }, { visibility, allowEvalModes })
  const mode = q.verifyMode
  const retrievedCandidateIds = hits.filter((h) => q.matchesCardFilter(h)).map((h) => h.id)
  const baseCoverage = { complete: true, budgetExhausted: false, conflictProbeComplete: mode === 'c2_full_verification' }

  if (mode === 'c0_retrieval_only') {
    const visibleHits = hits.filter((h) => q.matchesCardFilter(h))
    const top = visibleHits[0]
    return {
      mode,
      verificationLevel: q.verificationLevel,
      evaluatedAt: q.asOfIso,
      ...(q.explicitAsOf ? { asOf: q.asOfIso } : {}),
      status: top ? 'supported' : 'insufficient',
      accepted: Boolean(top),
      acceptedIds: top ? [top.id] : [],
      returnedAcceptedIds: top ? [top.id] : [],
      retrievedCandidateIds,
      rescuedIds: [],
      candidateIds: retrievedCandidateIds,
      coverage: { complete: false, budgetExhausted: false, conflictProbeComplete: false },
      reason: top ? 'retrieval_hit_unverified' : 'no_candidates',
      inspectedCount: top ? 1 : 0,
      bytesRead: 0,
      evidenceTokens: top ? estimateTokens(`${top.title} ${top.summary}`) : 0,
      rescuedCards: [],
    }
  }

  const parsed = analyzeEvidenceQuery(q.query)
  const ownsReader = !externalReader
  const reader = externalReader ?? createEvidenceReader({
    store,
    request: q.toStoreFilter({ includeExpired: true, excludeSuperseded: false, excludeExpired: false }),
  })

  try {
  let inspectedCount = 0
  let budgetExhausted = false
  let conflictProbeIncomplete = false
  const supported = []
  const staleMatches = []
  const failureReasons = []
  const inspectedIds = new Set()
  const rescuedCards = []

  const evaluateCandidate = (card, forceRead = false, hintRow = undefined) => {
    if (inspectedIds.has(card.id)) return
    if (!q.matchesCardFilter(card)) {
      failureReasons.push('scope_or_version_mismatch')
      return
    }

    const headerLower = `${card.id} ${card.title} ${card.summary} ${card.useWhen} ${card.snippet ?? ''}`.toLowerCase()
    const headerPromising = parsed.anchors.some((a) => headerLower.includes(a))
      || parsed.entities.some((e) => e.tokens.some((t) => headerLower.includes(t)))
      || parsed.subjectTerms.some((t) => headerLower.includes(t))
      || parsed.quotes.some((qt) => headerLower.includes(qt))

    const sameSourceAsSupported = supported.length > 0
      && card?.provenance?.evidence?.source !== undefined
      && supported.some((s) => s.card?.provenance?.evidence?.source === card.provenance.evidence.source)

    if (!forceRead && (supported.length === 0
      ? (!headerPromising || inspectedCount >= MAX_PROMISING_HEADER_READS)
      : (!headerPromising && !sameSourceAsSupported))) {
      if (inspectedCount >= MAX_PROMISING_HEADER_READS) budgetExhausted = true
      failureReasons.push('missing_entity')
      return
    }

    inspectedIds.add(card.id)
    const readRes = reader.read(card.id, { phase: 'verification', hintRow })
    if (readRes.status === 'budget_exhausted') {
      budgetExhausted = true
      failureReasons.push('verification_budget_exhausted')
      return
    }
    if (readRes.status !== 'ok') {
      failureReasons.push('unreadable_or_changed_record')
      return
    }
    const freshCard = readRes.card
    const body = readRes.body
    inspectedCount += 1
    const cutoffProblem = cutoffEvidenceProblem(freshCard, body, q.explicitAsOf ? q.asOfIso : undefined)
    if (cutoffProblem !== null) {
      failureReasons.push(cutoffProblem)
      return
    }

    const entityScope = checkEntityAndScope(freshCard, body, parsed, q)
    if (!entityScope.ok) {
      failureReasons.push(entityScope.reason)
      return
    }

    if (mode === 'c1_entity_scope') {
      supported.push({ card: freshCard, body })
      return
    }

    const topicMatch = hasPredicateTopicCoverage(entityScope.lower, parsed)

    const temporal = evaluateTemporalAndRevocation(freshCard, body, q.asOfMs, q.explicitAsOf)
    if (temporal.state === 'stale') {
      if (topicMatch) staleMatches.push({ id: freshCard.id, reason: temporal.reason })
      else failureReasons.push('partial_evidence')
      return
    }
    if (temporal.state === 'not_effective_yet') {
      failureReasons.push(temporal.reason)
      return
    }

    const predCheck = checkPredicatesAndCompleteness(freshCard, body, parsed, entityScope.fullText, entityScope.lower)
    if (!predCheck.ok) {
      failureReasons.push(predCheck.reason)
      return
    }

    supported.push({ card: freshCard, body })
  }

  const hasExplicitEntityTarget = parsed.entities.length > 0 || parsed.anchors.length > 0 || parsed.subjectTerms.length > 0
  for (let i = 0; i < hits.length; i += 1) {
    const forceRead = !hasExplicitEntityTarget ? (i < MAX_ACTIVE_BODY_READS && supported.length === 0) : (i === 0 && supported.length === 0)
    evaluateCandidate(hits[i], forceRead)
  }

  const entityTerms = [
    ...parsed.entities.flatMap((e) => e.tokens),
    ...parsed.subjectTerms,
  ].filter((t) => Array.from(t).length >= 2).slice(0, 4)

  let precollectedStaleRows = null
  let precollectedActiveFtsRows = null
  if (mode === 'c2_full_verification' && supported.length === 0 && entityTerms.length > 0) {
    const db = store.database()
    const broadFilter = q.includeExpired
      ? q.toStoreFilter()
      : q.toStoreFilter({ excludeSuperseded: false, excludeExpired: false, includeExpired: true })
    const { clauses, params } = store.workspaceClause(broadFilter, { alias: 'r.' })
    const ftsEligible = entityTerms.filter((t) => Array.from(t).length >= 3)
    const combinedLimit = MAX_CONFLICT_PROBE_ROWS + MAX_STALE_PROBE_ROWS + 1
    let combinedRows = []
    if (ftsEligible.length > 0) {
      const ftsExpr = ftsEligible.map((t) => `"${t.replaceAll('"', '""')}"`).join(' AND ')
      const whereSql = clauses.map((c) => `AND ${c}`).join(' ')
      const sql = `SELECT r.* FROM records_fts JOIN records r ON r.rowid = records_fts.rowid WHERE records_fts MATCH ? ${whereSql} LIMIT ${combinedLimit}`
      combinedRows = prepareCached(db, sql).all(ftsExpr, ...params)
      precollectedActiveFtsRows = []
    } else {
      const likeClause = entityTerms.map(() => 'r.title LIKE ?').join(' AND ')
      const whereSql = [...clauses, likeClause].join(' AND ')
      const sql = `SELECT r.* FROM records r WHERE ${whereSql} ORDER BY r.updated_at DESC LIMIT ${MAX_ENTITY_RESCUE_ROWS + MAX_STALE_PROBE_ROWS}`
      combinedRows = prepareCached(db, sql).all(...params, ...entityTerms.map((t) => `%${t}%`))
    }
    precollectedStaleRows = []
    let activeChecked = 0
    for (const row of combinedRows) {
      const card = store.cardFromRow(row)
      const isSuperseded = q.status === undefined && card.status === 'superseded'
      const validUntil = card?.provenance?.evidence?.validUntil
      const isExpired = !q.includeExpired && typeof validUntil === 'string' && Number.isFinite(Date.parse(validUntil)) && Date.parse(validUntil) <= q.asOfMs
      if (isSuperseded || isExpired) {
        precollectedStaleRows.push(row)
        continue
      }
      if (precollectedActiveFtsRows !== null) precollectedActiveFtsRows.push(row)
      if (activeChecked >= MAX_ENTITY_RESCUE_ROWS || inspectedIds.has(row.id)) continue
      activeChecked += 1
      const prevLen = supported.length
      evaluateCandidate(card, true, row)
      if (supported.length > prevLen) rescuedCards.push(card)
    }
  }

  // Independent bounded conflict probe (32 + 1 rows) in C2 mode!
  // Runs even when supported.length >= 1 so out-of-window conflicting records (rank 4/6/11+)
  // or unbounded same-source active sets (>32 rows) cannot silently pass as resolved.
  if (mode === 'c2_full_verification' && supported.length > 0) {
    const db = store.database()
    const probeLimit = MAX_CONFLICT_PROBE_ROWS + 1
    const probeRowsById = new Map()
    const primarySource = supported[0].card?.provenance?.evidence?.source

    const primaryVersion = supported[0].card?.provenance?.evidence?.version
    if (typeof primarySource === 'string' && primarySource.trim() && q.version === undefined) {
      const { clauses, params } = store.workspaceClause(q.toStoreFilter({ source: primarySource }), { alias: 'r.' })
      const diffVerClause = typeof primaryVersion === 'string' && primaryVersion
        ? `AND COALESCE(CASE WHEN json_valid(r.provenance_json) THEN json_extract(r.provenance_json, '$.evidence.version') ELSE NULL END, '') != ?`
        : ''
      const whereSql = `${clauses.join(' AND ')} ${diffVerClause}`
      const sql = `SELECT r.* FROM records r INDEXED BY records_evidence_source_index WHERE ${whereSql} LIMIT ${probeLimit}`
      const runParams = diffVerClause ? [...params, primaryVersion] : params
      for (const row of prepareCached(db, sql).all(...runParams)) probeRowsById.set(row.id, row)
    }

    const ftsEntityTerms = entityTerms.filter((t) => Array.from(t).length >= 3)
    if (q.source === undefined && probeRowsById.size <= MAX_CONFLICT_PROBE_ROWS && ftsEntityTerms.length > 0) {
      const { clauses, params } = store.workspaceClause(q.toStoreFilter(), { alias: 'r.' })
      const whereSql = clauses.map((c) => `AND ${c}`).join(' ')
      const baseParts = ftsEntityTerms.map((t) => `"${t.replaceAll('"', '""')}"`)
      for (const qt of parsed.quotes.filter((s) => Array.from(s).length >= 3).slice(0, 2)) {
        baseParts.push(`"${qt.replaceAll('"', '""')}"`)
      }
      for (const anc of parsed.anchors.filter((s) => Array.from(s).length >= 3).slice(0, 2)) {
        baseParts.push(`"${anc.replaceAll('"', '""')}"`)
      }
      const sql = `SELECT r.* FROM records_fts JOIN records r ON r.rowid = records_fts.rowid WHERE records_fts MATCH ? ${whereSql} LIMIT ${probeLimit}`
      let ftsRows = (precollectedActiveFtsRows !== null && parsed.quotes.length === 0 && parsed.anchors.length === 0)
        ? precollectedActiveFtsRows.slice(0, probeLimit)
        : prepareCached(db, sql).all(baseParts.join(' AND '), ...params)
      // Only pay the multi-synonym trigram OR cost when the entity alone exceeds 32 routine logs!
      if (ftsRows.length > MAX_CONFLICT_PROBE_ROWS && parsed.headGroupIds.length > 0) {
        const headGrp = parsed.predicateGroups.find((g) => g.groupId === parsed.headGroupIds[0])
        const syns = headGrp
          ? (TERM_TO_GROUP.get(headGrp.terms[0].toLowerCase()) ?? headGrp.terms).filter((w) => Array.from(w).length >= 3).slice(0, 8)
          : []
        if (syns.length > 0) {
          const narrowedExpr = [...baseParts, `(${syns.map((w) => `"${w.replaceAll('"', '""')}"`).join(' OR ')})`].join(' AND ')
          ftsRows = prepareCached(db, sql).all(narrowedExpr, ...params)
        }
      }
      for (const row of ftsRows) {
        if (!probeRowsById.has(row.id)) probeRowsById.set(row.id, row)
      }
    }

    if (probeRowsById.size > MAX_CONFLICT_PROBE_ROWS) {
      return {
        mode,
        verificationLevel: q.verificationLevel,
        evaluatedAt: q.asOfIso,
      ...(q.explicitAsOf ? { asOf: q.asOfIso } : {}),
        status: 'ambiguous',
        accepted: false,
        acceptedIds: [],
        returnedAcceptedIds: [],
        retrievedCandidateIds,
        rescuedIds: [],
        candidateIds: retrievedCandidateIds,
        coverage: { complete: false, budgetExhausted: true, conflictProbeComplete: false },
        reason: 'conflict_probe_budget_exhausted',
        inspectedCount,
        bytesRead: reader.stats().verificationLogicalBytes,
        evidenceTokens: 0,
        rescuedCards: [],
      }
    }

    for (const row of probeRowsById.values()) {
      if (inspectedIds.has(row.id)) continue
      const card = store.cardFromRow(row)
      if (!q.matchesCardFilter(card)) continue
      evaluateCandidate(card, true, row)
      if (budgetExhausted) {
        conflictProbeIncomplete = true
        break
      }
    }
    if (conflictProbeIncomplete) {
      return {
        mode,
        verificationLevel: q.verificationLevel,
        evaluatedAt: q.asOfIso,
      ...(q.explicitAsOf ? { asOf: q.asOfIso } : {}),
        status: 'ambiguous',
        accepted: false,
        acceptedIds: [],
        returnedAcceptedIds: [],
        retrievedCandidateIds,
        rescuedIds: [],
        candidateIds: retrievedCandidateIds,
        coverage: { complete: false, budgetExhausted: true, conflictProbeComplete: false },
        reason: 'conflict_probe_budget_exhausted',
        inspectedCount,
        bytesRead: reader.stats().verificationLogicalBytes,
        evidenceTokens: 0,
        rescuedCards: [],
      }
    }
  }

  const rescuedIds = rescuedCards.map((c) => c.id)

  if (supported.length > 0) {
    if (mode === 'c2_full_verification') {
      const conflictCheck = detectActiveConflict(supported, parsed)
      if (conflictCheck.conflict) {
        return {
          mode,
          verificationLevel: q.verificationLevel,
          evaluatedAt: q.asOfIso,
      ...(q.explicitAsOf ? { asOf: q.asOfIso } : {}),
          status: 'ambiguous',
          accepted: false,
          acceptedIds: [],
          returnedAcceptedIds: [],
          retrievedCandidateIds,
          rescuedIds: [],
          conflictIds: conflictCheck.conflictIds,
          candidateIds: retrievedCandidateIds,
          coverage: { complete: true, budgetExhausted: false, conflictProbeComplete: true },
          reason: conflictCheck.reason,
          inspectedCount,
          bytesRead: reader.stats().verificationLogicalBytes,
          evidenceTokens: 0,
          rescuedCards: [],
        }
      }
    }
    const coverage = {
      complete: mode === 'c2_full_verification',
      budgetExhausted: false,
      conflictProbeComplete: mode === 'c2_full_verification',
    }
    const canonicalSupported = []
    const identicalSourceKeyWinner = new Map()
    const sortedForDedup = [...supported].sort((a, b) => {
      const obsA = Date.parse(a.card?.provenance?.evidence?.observedAt ?? '') || 0
      const obsB = Date.parse(b.card?.provenance?.evidence?.observedAt ?? '') || 0
      return (obsB - obsA) || ((b.card?.updatedAt ?? 0) - (a.card?.updatedAt ?? 0))
    })
    for (const item of sortedForDedup) {
      const src = item.card?.provenance?.evidence?.source
      const ver = item.card?.provenance?.evidence?.version
      if (src && ver) {
        const key = `${src}\0${String(item.body ?? '').trim()}`
        const existingVer = identicalSourceKeyWinner.get(key)
        if (existingVer !== undefined && existingVer !== ver) continue
        identicalSourceKeyWinner.set(key, ver)
      }
      canonicalSupported.push(item)
    }
    const canonicalIds = new Set(canonicalSupported.map((s) => s.card.id))
    const finalSupported = supported.filter((s) => canonicalIds.has(s.card.id))
    const acceptedIds = finalSupported.map((s) => s.card.id)
    const totalEvidenceTokens = finalSupported.reduce(
      (sum, item) => sum + estimateTokens(`${item.card.title}\n${item.body}`),
      0,
    )
    return {
      mode,
      verificationLevel: q.verificationLevel,
      evaluatedAt: q.asOfIso,
      ...(q.explicitAsOf ? { asOf: q.asOfIso } : {}),
      status: 'supported',
      accepted: mode === 'c2_full_verification' ? (coverage.complete && coverage.conflictProbeComplete) : true,
      acceptedIds,
      returnedAcceptedIds: acceptedIds.filter((id) => retrievedCandidateIds.includes(id)),
      retrievedCandidateIds,
      rescuedIds,
      candidateIds: retrievedCandidateIds,
      coverage,
      reason: 'verified_support',
      inspectedCount,
      bytesRead: reader.stats().verificationLogicalBytes,
      evidenceTokens: totalEvidenceTokens,
      rescuedCards,
    }
  }

  if (staleMatches.length > 0) {
    return {
      mode,
      verificationLevel: q.verificationLevel,
      evaluatedAt: q.asOfIso,
      ...(q.explicitAsOf ? { asOf: q.asOfIso } : {}),
      status: 'stale',
      accepted: false,
      acceptedIds: [],
      returnedAcceptedIds: [],
      retrievedCandidateIds,
      rescuedIds: [],
      staleIds: staleMatches.map((s) => s.id),
      candidateIds: retrievedCandidateIds,
      coverage: { ...baseCoverage, budgetExhausted },
      reason: staleMatches[0].reason,
      inspectedCount,
      bytesRead: reader.stats().verificationLogicalBytes,
      evidenceTokens: 0,
      rescuedCards: [],
    }
  }

  if (mode === 'c2_full_verification' && !q.includeExpired && (parsed.entities.length > 0 || parsed.anchors.length > 0 || parsed.subjectTerms.length > 0)) {
    const probeTerms = [
      ...parsed.entities.flatMap((e) => e.tokens),
      ...parsed.anchors,
      ...parsed.subjectTerms,
    ].filter((t) => Array.from(t).length >= 2).slice(0, 4)

    if (probeTerms.length > 0) {
      const db = store.database()
      const { clauses, params } = store.workspaceClause(
        q.toStoreFilter({
          excludeSuperseded: false,
          excludeExpired: false,
          includeExpired: true,
        }),
        { alias: 'r.' },
      )
      const staleClause = `(r.status = 'superseded' OR (json_valid(r.provenance_json) AND typeof(json_extract(r.provenance_json, '$.evidence.validUntil')) = 'text' AND json_extract(r.provenance_json, '$.evidence.validUntil') <= ?))`
      const ftsEligible = probeTerms.filter((t) => Array.from(t).length >= 3)
      let probeRows
      if (precollectedStaleRows !== null && parsed.anchors.length === 0) {
        probeRows = precollectedStaleRows.slice(0, MAX_STALE_PROBE_ROWS)
      } else if (ftsEligible.length > 0) {
        const ftsExpr = ftsEligible.map((t) => `"${t.replaceAll('"', '""')}"`).join(' AND ')
        const whereSql = [...clauses, staleClause].map((c) => `AND ${c}`).join(' ')
        const sql = `SELECT r.* FROM records_fts JOIN records r ON r.rowid = records_fts.rowid WHERE records_fts MATCH ? ${whereSql} LIMIT ${MAX_STALE_PROBE_ROWS}`
        probeRows = prepareCached(db, sql).all(ftsExpr, ...params, q.asOfIso)
      } else {
        const termClause = probeTerms.map(() => '(r.title LIKE ? OR r.summary LIKE ?)').join(' AND ')
        const whereSql = [...clauses, staleClause, termClause].join(' AND ')
        const sql = `SELECT r.* FROM records r WHERE ${whereSql} ORDER BY r.updated_at DESC LIMIT ${MAX_STALE_PROBE_ROWS}`
        probeRows = prepareCached(db, sql).all(...params, q.asOfIso, ...probeTerms.flatMap((t) => [`%${t}%`, `%${t}%`]))
      }
      for (const row of probeRows) {
        const card = store.cardFromRow(row)
        if (!q.matchesCardFilter(card)) continue
        const readRes = reader.read(card.id, { phase: 'verification', hintRow: row })
        if (readRes.status === 'budget_exhausted') {
          budgetExhausted = true
          break
        }
        if (readRes.status !== 'ok') continue
        const body = readRes.body
        inspectedCount += 1
        if (cutoffEvidenceProblem(readRes.card, body, q.explicitAsOf ? q.asOfIso : undefined) !== null) continue
        const entityScope = checkEntityAndScope(readRes.card, body, parsed, q)
        if (!entityScope.ok) continue
        const predCheck = checkPredicatesAndCompleteness(card, body, parsed, entityScope.fullText, entityScope.lower)
        if (!predCheck.ok) continue
        const temporal = evaluateTemporalAndRevocation(card, body, q.asOfMs, q.explicitAsOf)
        if (temporal.state !== 'stale') continue
        return {
          mode,
          verificationLevel: q.verificationLevel,
          evaluatedAt: q.asOfIso,
      ...(q.explicitAsOf ? { asOf: q.asOfIso } : {}),
          status: 'stale',
          accepted: false,
          acceptedIds: [],
          returnedAcceptedIds: [],
          retrievedCandidateIds,
          rescuedIds: [],
          staleIds: [card.id],
          candidateIds: retrievedCandidateIds,
          coverage: { ...baseCoverage, budgetExhausted },
          reason: temporal.reason,
          inspectedCount,
          bytesRead: reader.stats().verificationLogicalBytes,
          evidenceTokens: 0,
          rescuedCards: [],
        }
      }
    }
  }

  const priority = [
    'verification_budget_exhausted',
    'unreadable_or_changed_record',
    'truncated_or_incomplete',
    'partial_evidence',
    'not_yet_observed_at_as_of',
    'insufficient_historical_timestamp',
    'scope_or_version_mismatch',
    'original_body_missing',
    'observation_time_conflict',
    'observation_outside_cutoff',
    'missing_quoted_literal',
    'near_name_mismatch',
    'missing_entity',
  ]
  const chosenReason = hits.length === 0
    ? 'no_candidates'
    : (priority.find((code) => failureReasons.includes(code)) ?? 'insufficient_evidence')

  return {
    mode,
    verificationLevel: q.verificationLevel,
    evaluatedAt: q.asOfIso,
      ...(q.explicitAsOf ? { asOf: q.asOfIso } : {}),
    status: 'insufficient',
    accepted: false,
    acceptedIds: [],
    returnedAcceptedIds: [],
    retrievedCandidateIds,
    rescuedIds: [],
    candidateIds: retrievedCandidateIds,
    coverage: { complete: !budgetExhausted, budgetExhausted, conflictProbeComplete: mode === 'c2_full_verification' },
    reason: chosenReason,
    inspectedCount,
    bytesRead: reader.stats().verificationLogicalBytes,
    evidenceTokens: 0,
    rescuedCards: [],
  }
  } finally {
    if (ownsReader) reader.close()
  }
}
