/**
 * Runtime manifest verification, cgroup/disk prechecks, sample aggregation, and
 * JSON-to-Markdown report generation for Memex archive-scale-v2 (T03).
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statfsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

export const HASH_ALGO_VERSION = 'memex-runtime-sha256-v1'

function listRuntimeFiles(rootDir) {
  const out = []
  const rootPkg = join(rootDir, 'package.json')
  if (existsSync(rootPkg)) out.push(rootPkg)
  const pkgsDir = join(rootDir, 'packages')
  if (existsSync(pkgsDir)) {
    for (const entry of readdirSync(pkgsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name === 'memex') continue
      const walk = (dir) => {
        for (const item of readdirSync(dir, { withFileTypes: true })) {
          if (item.name === 'node_modules' || item.name === 'modules' || item.name === '__pycache__') continue
          const full = join(dir, item.name)
          if (item.isDirectory()) walk(full)
          else if (item.isFile() && /\.(?:js|mjs|json)$/.test(item.name)) out.push(full)
        }
      }
      walk(join(pkgsDir, entry.name))
    }
  }
  return out.sort((a, b) => relative(rootDir, a).localeCompare(relative(rootDir, b)))
}

export function computeRuntimeSha256(rootDir) {
  const abs = resolve(rootDir)
  const hasher = createHash('sha256')
  hasher.update(`algo:${HASH_ALGO_VERSION}\n`)
  for (const file of listRuntimeFiles(abs)) {
    const rel = relative(abs, file).replaceAll('\\', '/')
    const bytes = readFileSync(file)
    const digest = createHash('sha256').update(bytes).digest('hex')
    hasher.update(`${rel}\t${bytes.length}\t${digest}\n`)
  }
  return hasher.digest('hex')
}

export function verifyRuntimeSpec(spec) {
  const rootPath = resolve(spec.root)
  if (!existsSync(rootPath)) throw new Error(`Runtime ${spec.name} root missing: ${rootPath}`)
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: rootPath, encoding: 'utf8' }).trim()
  const tree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: rootPath, encoding: 'utf8' }).trim()
  const porcelain = execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: rootPath, encoding: 'utf8' })
  const dirty = porcelain.split('\n').filter((line) => line.trim().length > 0)
  if (!spec.allowDirty && dirty.length > 0) {
    throw new Error(`Runtime ${spec.name} working tree is dirty: ${dirty.slice(0, 3).join('; ')}`)
  }
  if (spec.commit && commit !== spec.commit) {
    throw new Error(`Runtime ${spec.name} commit mismatch: expected ${spec.commit}, got ${commit}`)
  }
  if (spec.tree && tree !== spec.tree) {
    throw new Error(`Runtime ${spec.name} tree mismatch: expected ${spec.tree}, got ${tree}`)
  }
  const runtimeSha256 = computeRuntimeSha256(rootPath)
  if (spec.runtimeSha256 && runtimeSha256 !== spec.runtimeSha256) {
    throw new Error(`Runtime ${spec.name} runtime_sha256 mismatch: expected ${spec.runtimeSha256}, got ${runtimeSha256}`)
  }
  const pkgVer = JSON.parse(readFileSync(join(rootPath, 'package.json'), 'utf8')).version
  return {
    name: spec.name,
    root: rootPath,
    packageVersion: pkgVer,
    commit,
    tree,
    runtimeSha256,
    hashAlgo: HASH_ALGO_VERSION,
    clean: dirty.length === 0,
    capabilities: spec.capabilities ?? {},
    entryRelpath: spec.entryRelpath ?? 'packages/memex-mcp/bin/server.mjs',
  }
}

export function loadScaleManifest(manifestPath, { repoRoot } = {}) {
  const absPath = resolve(manifestPath)
  const raw = JSON.parse(readFileSync(absPath, 'utf8'))
  const base = dirname(absPath)
  const anchorRepo = repoRoot ? resolve(repoRoot) : resolve(base, '../../..')
  if (raw.protocol_path) {
    const protoAbs = resolve(anchorRepo, raw.protocol_path)
    const actualSha = createHash('sha256').update(readFileSync(protoAbs)).digest('hex')
    if (raw.protocol_sha256 && actualSha !== raw.protocol_sha256) {
      throw new Error(`Protocol SHA-256 mismatch: expected ${raw.protocol_sha256}, got ${actualSha}`)
    }
  }
  const specs = {}
  for (const [name, item] of Object.entries(raw.runtimes ?? {})) {
    const resolvedRoot = item.root.startsWith('/') ? item.root : resolve(base, item.root)
    specs[name] = {
      name,
      root: resolvedRoot,
      commit: item.commit,
      tree: item.tree,
      runtimeSha256: item.runtime_sha256,
      capabilities: item.capabilities ?? {},
      entryRelpath: item.entry_relpath ?? 'packages/memex-mcp/bin/server.mjs',
      allowDirty: Boolean(item.allow_dirty),
    }
  }
  return { raw, specs }
}

export function precheckResources({ workDir, predictedDeltaBytes }) {
  const fsStat = statfsSync(workDir)
  const totalDiskBytes = Number(fsStat.blocks) * Number(fsStat.bsize)
  const availDiskBytes = Number(fsStat.bavail) * Number(fsStat.bsize)
  const requiredFreeAfter = Math.ceil(totalDiskBytes * 0.20)
  const requiredAvail = Math.max(predictedDeltaBytes * 2, predictedDeltaBytes + requiredFreeAfter)

  let cgroupMemMaxBytes = null
  try {
    const cgroupTxt = readFileSync('/sys/fs/cgroup/memory.max', 'utf8').trim()
    if (cgroupTxt !== 'max') cgroupMemMaxBytes = Number(cgroupTxt)
  } catch {}
  let memTotalBytes = null
  try {
    const meminfo = readFileSync('/proc/meminfo', 'utf8')
    const m = meminfo.match(/^MemTotal:\s+(\d+)\s+kB/m)
    if (m) memTotalBytes = Number(m[1]) * 1024
  } catch {}
  const effectiveMemoryLimitBytes = cgroupMemMaxBytes ?? memTotalBytes

  const diskOk = availDiskBytes >= requiredAvail
  return {
    passed: diskOk,
    reason: diskOk ? null : `insufficient_disk_budget: avail=${availDiskBytes} required=${requiredAvail}`,
    totalDiskBytes,
    availDiskBytes,
    predictedDeltaBytes,
    requiredAvailBytes: requiredAvail,
    cgroupMemMaxBytes,
    memTotalBytes,
    effectiveMemoryLimitBytes,
    rssAbortCeilingBytes: effectiveMemoryLimitBytes ? Math.floor(effectiveMemoryLimitBytes * 0.80) : null,
  }
}

export function percentileNearestRank(values, p) {
  if (!values || values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1))
  return Number(sorted[idx].toFixed(3))
}

export function medianOf(values) {
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b)
  if (clean.length === 0) return null
  const mid = Math.floor(clean.length / 2)
  const val = clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2
  return Number(val.toFixed(3))
}

export function computePeakRssSummary({ sampledRssMib = [], sampleIntervalMs = 25, osVmHwmMib = null }) {
  const valid = sampledRssMib.filter((v) => typeof v === 'number' && Number.isFinite(v))
  const sampledPeak = valid.length > 0 ? Number(Math.max(...valid).toFixed(2)) : null
  const finalSample = valid.length > 0 ? Number(valid[valid.length - 1].toFixed(2)) : null
  return {
    sampledPeakRssMib: sampledPeak,
    finalSampleRssMib: finalSample,
    sampleIntervalMs,
    osPeakRssMib: typeof osVmHwmMib === 'number' && Number.isFinite(osVmHwmMib) ? Number(osVmHwmMib.toFixed(2)) : null,
  }
}

export function aggregateScaleSamples(samples, { wallWindowMs } = {}) {
  const offeredCount = samples.length
  const ok = samples.filter((s) => s.error === null && typeof s.clientElapsedMs === 'number')
  const errorCount = samples.filter((s) => s.error !== null).length
  const timeoutCount = samples.filter((s) => typeof s.error === 'string' && s.error.includes('timeout')).length
  const clientLats = ok.map((s) => s.clientElapsedMs)
  const serviceLats = ok.map((s) => s.serviceMs).filter((v) => typeof v === 'number')
  const queueLats = ok.map((s) => s.queueMs).filter((v) => typeof v === 'number')
  const wallSec = wallWindowMs && wallWindowMs > 0 ? wallWindowMs / 1000 : null

  return {
    offeredCount,
    completedOkCount: ok.length,
    errorCount,
    timeoutCount,
    offeredQps: wallSec ? Number((offeredCount / wallSec).toFixed(2)) : null,
    effectiveOkQps: wallSec ? Number((ok.length / wallSec).toFixed(2)) : null,
    clientElapsedMs: {
      p50: percentileNearestRank(clientLats, 0.50),
      p95: percentileNearestRank(clientLats, 0.95),
      p99: percentileNearestRank(clientLats, 0.99),
      mean: clientLats.length > 0 ? Number((clientLats.reduce((a, b) => a + b, 0) / clientLats.length).toFixed(3)) : null,
    },
    serviceMs: serviceLats.length > 0
      ? {
          p50: percentileNearestRank(serviceLats, 0.50),
          p95: percentileNearestRank(serviceLats, 0.95),
          p99: percentileNearestRank(serviceLats, 0.99),
        }
      : null,
    queueMs: queueLats.length > 0
      ? {
          p50: percentileNearestRank(queueLats, 0.50),
          p95: percentileNearestRank(queueLats, 0.95),
          p99: percentileNearestRank(queueLats, 0.99),
        }
      : null,
  }
}

export function validateScaleReceiptConsistency(receipt) {
  if (!receipt || typeof receipt !== 'object') throw new Error('Scale receipt must be an object')
  if (!Number.isSafeInteger(receipt.corpus?.visibleTokens) || receipt.corpus.visibleTokens <= 0) {
    throw new Error('Scale receipt corpus.visibleTokens must be a positive integer')
  }
  const expMut = receipt.mutationsProtocol?.expected
  const exeMut = receipt.mutationsProtocol?.executed
  if (expMut && exeMut) {
    for (const key of ['insert', 'update', 'archive', 'restore', 'delete']) {
      if (Number(expMut[key]) !== Number(exeMut[key])) {
        throw new Error(`Mutation protocol mismatch on ${key}: expected ${expMut[key]}, executed ${exeMut[key]}`)
      }
    }
  }
  for (const cell of receipt.cells ?? []) {
    if (cell.offeredRequestsPerRound < cell.independentQualityN) {
      throw new Error(`Cell ${cell.cellId} offeredRequestsPerRound (${cell.offeredRequestsPerRound}) < independentQualityN (${cell.independentQualityN})`)
    }
    if (!cell.hasAcceptanceLayer && cell.exactSupportRate !== null) {
      throw new Error(`Cell ${cell.cellId} without acceptance layer cannot report exactSupportRate`)
    }
  }
  return true
}

export function renderScaleReportMarkdown(receipt) {
  validateScaleReceiptConsistency(receipt)
  const c = receipt.corpus
  const fmtInt = (n) => Number(n).toLocaleString('en-US')
  const mutExp = receipt.mutationsProtocol?.expected ?? {}
  const mutExe = receipt.mutationsProtocol?.executed ?? {}
  const mutLine = ['insert', 'update', 'archive', 'restore', 'delete']
    .map((k) => `${k}=${mutExe[k] ?? 0}/${mutExp[k] ?? 0}`)
    .join(', ')

  const cellRows = (receipt.cells ?? []).map((cell) => {
    const recallStr = cell.candidateTop5Recall === null || cell.candidateTop5Recall === undefined
      ? '—'
      : `${(cell.candidateTop5Recall * 100).toFixed(2)}%`
    const accStr = cell.hasAcceptanceLayer && cell.exactSupportRate !== null
      ? `${(cell.exactSupportRate * 100).toFixed(2)}%`
      : '—（无接受层）'
    const lat = cell.clientElapsedMs ?? {}
    const latStr = [lat.p50, lat.p95, lat.p99].map((v) => (typeof v === 'number' ? v.toFixed(2) : 'null')).join(' / ')
    return `| \`${cell.cellId}\` | \`${cell.arm}\` | \`${cell.cacheState}\` | ${cell.concurrency} | offered_per_round=${cell.offeredRequestsPerRound}, independent_quality_n=${cell.independentQualityN} | ${recallStr} | ${accStr} | ${latStr} | ${cell.errorCount} |`
  }).join('\n')

  return `# Memex 规模与并发基准自动报告（\`${receipt.schemaVersion}\` · preset=\`${receipt.preset}\`）

协议版本：\`${receipt.protocolVersion}\` · 已测缓存态：\`${(receipt.cacheStatesTested ?? []).join(', ')}\`
OS 冷缓存控制态（\`os_cold_controlled\`）：\`${receipt.osColdControlledStatus?.status ?? 'not_executed'}\`（原因：\`${receipt.osColdControlledStatus?.reason ?? 'n/a'}\`）

## 1. 语料与在线变更计数（严格映射自机器回执 JSON）

- 可见归档估算 Token：\`${fmtInt(c.visibleTokens)}\`（估算器：\`${c.tokenEstimator}\`）
- 总记录数 / 冷记录数 / 唯一正文数：\`${fmtInt(c.totalRecords)}\` / \`${fmtInt(c.coldRecords)}\` / \`${fmtInt(c.uniqueBodies)}\`
- 逻辑原文总字节：\`${fmtInt(c.logicalBytes)}\` bytes
- 分项变更协议执行核对：\`${mutLine}\`

## 2. 分阶段客户端外部延迟与质量矩阵

| Cell ID | 对照臂 | 缓存状态 | 并发度 | 计时请求数 vs 独立质量样本数 | 候选 Top-5 召回 | 严格精确接受率 | 外部 \`clientElapsedMs\` \`p50 / p95 / p99\` | 错误/超时数 |
| --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: |
${cellRows}
`
}
