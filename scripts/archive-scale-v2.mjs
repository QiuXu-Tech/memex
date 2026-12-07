#!/usr/bin/env node
/**
 * Reproducible multi-runtime scale & MCP stage benchmark (archive-scale-v2 / T03).
 *
 * Usage:
 *   node scripts/archive-scale-v2.mjs --runtime-manifest docs/research/v0.67/baseline-manifest.json --preset smoke --out /tmp/scale-out
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  aggregateScaleSamples,
  computePeakRssSummary,
  loadScaleManifest,
  medianOf,
  precheckResources,
  renderScaleReportMarkdown,
  validateScaleReceiptConsistency,
  verifyRuntimeSpec,
} from './bench/manifest.mjs'
import { runMcpConcurrentLoad } from './bench/mcp-load.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..')
const WORKER_SCRIPT = join(HERE, 'bench', 'worker.mjs')

const PRESETS = {
  smoke: {
    targetVisibleTokens: 500_000,
    predictedBytesPerRuntime: 22 * 1024 * 1024,
    sourceModes: ['shared-uniform'],
    concurrencies: [1, 4],
    defaultRounds: 2,
    defaultReplays: 3,
  },
  '10m': {
    targetVisibleTokens: 10_000_000,
    predictedBytesPerRuntime: 260 * 1024 * 1024,
    sourceModes: ['unique', 'shared-uniform', 'shared-zipf'],
    concurrencies: [1, 4, 16],
    defaultRounds: 5,
    defaultReplays: 125, // 8 queries * 125 = 1,000 accounted requests per round on main cells
  },
  '100m': {
    targetVisibleTokens: 100_000_000,
    predictedBytesPerRuntime: 2600 * 1024 * 1024,
    sourceModes: ['shared-uniform', 'shared-zipf'],
    concurrencies: [1, 4, 16],
    defaultRounds: 5,
    defaultReplays: 125,
  },
  '200m': {
    targetVisibleTokens: 200_000_000,
    predictedBytesPerRuntime: 5200 * 1024 * 1024,
    sourceModes: ['shared-uniform', 'shared-zipf'],
    concurrencies: [1, 4, 16],
    defaultRounds: 5,
    defaultReplays: 125,
  },
}

function parseCli(argv) {
  const args = {
    runtimeManifest: null,
    preset: 'smoke',
    outDir: null,
    rounds: null,
    replays: null,
    secondaryReplays: 8,
    sourceModes: null,
    concurrencies: null,
    cacheStates: null,
    reuseStores: null,
    skipUnscoped: false,
    skipMutations: false,
    onlyUnscopedAndMutations: false,
  }
  for (let i = 2; i < argv.length; i += 1) {
    const tok = argv[i]
    const next = () => argv[++i]
    if (tok === '--runtime-manifest') args.runtimeManifest = resolve(next())
    else if (tok === '--preset') args.preset = next()
    else if (tok === '--out') args.outDir = resolve(next())
    else if (tok === '--rounds') args.rounds = Number(next())
    else if (tok === '--replays') args.replays = Number(next())
    else if (tok === '--secondary-replays') args.secondaryReplays = Number(next())
    else if (tok === '--source-modes') args.sourceModes = next().split(',').map((s) => s.trim()).filter(Boolean)
    else if (tok === '--concurrencies') {
      const raw = next().trim()
      args.concurrencies = raw ? raw.split(',').map(Number) : []
    } else if (tok === '--cache-states') {
      args.cacheStates = next().split(',').map((s) => s.trim()).filter(Boolean)
    } else if (tok === '--reuse-stores') {
      args.reuseStores = resolve(next())
    } else if (tok === '--skip-unscoped') {
      args.skipUnscoped = true
    } else if (tok === '--skip-mutations') {
      args.skipMutations = true
    } else if (tok === '--only-unscoped-and-mutations') {
      args.onlyUnscopedAndMutations = true
    } else throw new Error(`Unknown CLI argument: ${tok}`)
  }
  if (!args.runtimeManifest) throw new Error('--runtime-manifest FILE is required (implicit current checkout is disallowed)')
  if (!PRESETS[args.preset]) throw new Error(`Unsupported --preset ${args.preset}`)
  if (!args.outDir) throw new Error('--out DIR is required')
  return args
}

function scoreScaleQuality(samples, baseQueries, hasAcceptanceLayer) {
  const firstByQuery = new Map()
  for (const s of samples) {
    if (!firstByQuery.has(s.independentId)) firstByQuery.set(s.independentId, s)
  }
  const ansQueries = baseQueries.filter((q) => q.answerable)
  const unansQueries = baseQueries.filter((q) => !q.answerable)
  let top5Hits = 0
  let exactSupport = 0
  for (const q of ansQueries) {
    const out = firstByQuery.get(q.independentId)
    const hits = out?.hitIds ?? []
    const allowed = new Set(q.goldIds)
    if (!out?.error && hits.slice(0, 5).some((id) => allowed.has(id))) top5Hits += 1
    if (hasAcceptanceLayer && !out?.error) {
      const acc = out?.acceptedIds ?? []
      const hasGold = acc.some((id) => allowed.has(id))
      const hasWrong = acc.some((id) => !allowed.has(id))
      if (acc.length > 0 && hasGold && !hasWrong) exactSupport += 1
    }
  }
  let falseAccept = 0
  for (const q of unansQueries) {
    const out = firstByQuery.get(q.independentId)
    if (hasAcceptanceLayer && !out?.error) {
      const acc = out?.acceptedIds ?? []
      if (acc.length > 0 || out?.verification?.accepted === true) falseAccept += 1
    }
  }
  return {
    independentQualityN: baseQueries.length,
    answerableN: ansQueries.length,
    unanswerableN: unansQueries.length,
    candidateTop5Recall: ansQueries.length > 0 ? Number((top5Hits / ansQueries.length).toFixed(4)) : null,
    exactSupportRate: hasAcceptanceLayer && ansQueries.length > 0 ? Number((exactSupport / ansQueries.length).toFixed(4)) : null,
    falseAcceptanceRate: hasAcceptanceLayer && unansQueries.length > 0 ? Number((falseAccept / unansQueries.length).toFixed(4)) : null,
  }
}

async function main() {
  const cli = parseCli(process.argv)
  const presetCfg = PRESETS[cli.preset]
  const rounds = cli.rounds ?? presetCfg.defaultRounds
  const replays = cli.replays ?? presetCfg.defaultReplays
  const sourceModes = cli.sourceModes ?? presetCfg.sourceModes
  const concurrencies = cli.onlyUnscopedAndMutations ? [] : (cli.concurrencies ?? presetCfg.concurrencies)

  mkdirSync(cli.outDir, { recursive: true })
  const { raw: manifestRaw, specs } = loadScaleManifest(cli.runtimeManifest, { repoRoot: REPO_ROOT })
  const runtimeReceipts = {}
  for (const [name, spec] of Object.entries(specs)) {
    runtimeReceipts[name] = verifyRuntimeSpec(spec)
  }

  const runtimeCount = Object.keys(specs).length
  const predictedDeltaBytes = presetCfg.predictedBytesPerRuntime * runtimeCount * sourceModes.length
  const workBase = process.env.MEMEX_BENCH_TMPDIR ? resolve(process.env.MEMEX_BENCH_TMPDIR) : tmpdir()
  const precheck = precheckResources({ workDir: cli.outDir, predictedDeltaBytes })
  if (!precheck.passed) {
    const abortReceipt = {
      schemaVersion: 'memex-archive-scale-v2.0',
      status: 'resource_abort',
      preset: cli.preset,
      protocolVersion: manifestRaw.protocol_version ?? 'v0.67-eval-protocol-1.0',
      precheck,
      runtimes: runtimeReceipts,
    }
    writeFileSync(join(cli.outDir, 'scale-receipt.json'), `${JSON.stringify(abortReceipt, null, 2)}\n`)
    console.error(`RESOURCE PRECHECK BLOCKED (${cli.preset}): ${precheck.reason}`)
    process.exit(3)
  }

  const rssCeilingMib = precheck.rssAbortCeilingBytes ? precheck.rssAbortCeilingBytes / (1024 * 1024) : null
  const workRoot = cli.reuseStores ? cli.reuseStores : mkdtempSync(join(workBase, `memex-scale-v2-${cli.preset}-`))
  mkdirSync(workRoot, { recursive: true })

  try {
    const arms = []
    for (const [rtName, spec] of Object.entries(specs)) {
      if (rtName === 'B66') {
        arms.push({ armName: 'B66', rtName, spec, extraArgs: ['--evidence-search'], verify: false, instrumented: false })
      } else {
        const stageFlags = spec.capabilities?.stage_timing ? ['--stage-timing'] : []
        arms.push({ armName: `${rtName}_off`, rtName, spec, extraArgs: ['--evidence-search', ...stageFlags], verify: false, instrumented: Boolean(spec.capabilities?.stage_timing) })
        if (spec.capabilities?.verify_evidence) {
          arms.push({ armName: `${rtName}_on`, rtName, spec, extraArgs: ['--evidence-search', '--evidence-verify', ...stageFlags], verify: true, instrumented: Boolean(spec.capabilities?.stage_timing) })
        }
      }
    }

    const cells = []
    let primaryCorpus = null
    let primaryMutations = null
    const storeStatsByRuntime = {}

    for (const sourceMode of sourceModes) {
      const builtByRt = {}
      for (const [rtName, spec] of Object.entries(specs)) {
        const stDir = join(workRoot, `${sourceMode}-${rtName}-store`)
        const wsDir = join(workRoot, `${sourceMode}-ws`)
        const otherDir = join(workRoot, `${sourceMode}-other`)
        const metaPath = join(workRoot, `${sourceMode}-${rtName}-meta.json`)
        mkdirSync(wsDir, { recursive: true })
        mkdirSync(otherDir, { recursive: true })

        if (cli.reuseStores && existsSync(metaPath) && existsSync(stDir)) {
          const cached = JSON.parse(readFileSync(metaPath, 'utf8'))
          builtByRt[rtName] = { ...cached.parsed, storeRoot: stDir, wsDir }
          storeStatsByRuntime[`${sourceMode}:${rtName}`] = cached.storeStats
          primaryCorpus ??= cached.parsed.corpus
        } else {
          const out = execFileSync(
            process.execPath,
            [WORKER_SCRIPT, spec.root, 'build', JSON.stringify({
              storeRoot: stDir,
              wsDir,
              otherWsDir: otherDir,
              targetVisibleTokens: presetCfg.targetVisibleTokens,
              sourceMode,
            })],
            { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
          )
          const parsed = JSON.parse(out.trim().split('\n').pop())
          builtByRt[rtName] = { ...parsed, storeRoot: stDir, wsDir }
          const coreOut = execFileSync(
            process.execPath,
            [WORKER_SCRIPT, spec.root, 'core_bench', JSON.stringify({
              storeRoot: stDir,
              wsDir,
              queries: parsed.queries,
              replays: Math.min(replays, 25),
              evidenceSearch: true,
            })],
            { encoding: 'utf8' },
          )
          const coreParsed = JSON.parse(coreOut.trim().split('\n').pop())
          const storeStats = {
            buildMs: parsed.buildMs,
            sameProcessReopenMs: parsed.sameProcessReopenMs,
            sqliteIndexBytes: parsed.corpus.sqliteIndexBytes,
            totalStoreBytes: parsed.corpus.totalStoreBytes,
            coreDirectSearchMs: coreParsed,
          }
          storeStatsByRuntime[`${sourceMode}:${rtName}`] = storeStats
          if (cli.reuseStores) {
            writeFileSync(metaPath, `${JSON.stringify({ parsed, storeStats }, null, 2)}\n`)
          }
          primaryCorpus ??= parsed.corpus
        }
      }

      for (const concurrency of concurrencies) {
        const defaultStates = concurrency === 1 ? ['warm_process', 'restarted_process_warm_fs'] : ['warm_process']
        const cacheStates = cli.cacheStates ?? defaultStates
        for (const cacheState of cacheStates) {
          const perArmRounds = new Map(arms.map((a) => [a.armName, []]))

          for (let r = 0; r < rounds; r += 1) {
            const orderedArms = r % 2 === 0 ? arms : [...arms].reverse()
            for (const arm of orderedArms) {
              const built = builtByRt[arm.rtName]
              const baseQueries = built.queries
              const effectiveReplays = concurrency === 1 && cacheState === 'warm_process' ? replays : Math.max(1, Math.min(replays, cli.secondaryReplays))
              const requests = []
              for (let rep = 0; rep < effectiveReplays; rep += 1) {
                for (const bq of baseQueries) {
                  requests.push({
                    queryId: `${bq.queryId}-rep${rep}`,
                    independentId: bq.independentId,
                    arguments: bq.scopedArgs,
                  })
                }
              }
              const warmupRequests = cacheState === 'warm_process'
                ? baseQueries.slice(0, 4).map((bq) => ({ arguments: bq.scopedArgs }))
                : []

              const loadRes = await runMcpConcurrentLoad({
                nodeBin: process.execPath,
                serverEntry: join(arm.spec.root, arm.spec.entryRelpath ?? 'packages/memex-mcp/bin/server.mjs'),
                serverArgs: [
                  '--root', built.storeRoot,
                  '--cwd', built.wsDir,
                  '--session', 'scale-reader',
                  '--levels', 'l2,l3',
                  ...arm.extraArgs,
                ],
                cwd: arm.spec.root,
                requests,
                warmupRequests,
                concurrency,
                requestTimeoutMs: Number(manifestRaw.request_timeout_s ?? 30) * 1000,
                rssAbortCeilingMib: rssCeilingMib,
                hasServerStageInstrumentation: arm.instrumented,
                uninstrumentedReason: arm.rtName === 'B66' ? 'unmodified_b66_baseline' : 'server_stage_timing_disabled',
              })

              const agg = aggregateScaleSamples(loadRes.samples, { wallWindowMs: loadRes.steadyStateWallMs })
              const rss = computePeakRssSummary({
                sampledRssMib: loadRes.sampledRssMib,
                sampleIntervalMs: loadRes.sampleIntervalMs,
                osVmHwmMib: loadRes.osVmHwmMib,
              })
              const quality = scoreScaleQuality(loadRes.samples, baseQueries, arm.verify)
              console.error(`[progress] ${sourceMode} c${concurrency} ${cacheState} r${r + 1}/${rounds} ${arm.armName} n=${requests.length} wallMs=${loadRes.steadyStateWallMs} err=${agg.errorCount}`)
              perArmRounds.get(arm.armName).push({
                round: r,
                startupMs: loadRes.startupMs,
                steadyStateWallMs: loadRes.steadyStateWallMs,
                resourceAborted: loadRes.resourceAborted,
                ...agg,
                rss,
                quality,
              })
            }
          }

          for (const arm of arms) {
            const rList = perArmRounds.get(arm.armName)
            const q0 = rList[0].quality
            const totalErrors = rList.reduce((s, x) => s + x.errorCount, 0)
            const maxOsRss = Math.max(...rList.map((x) => x.rss.osPeakRssMib ?? 0))
            const maxSampledRss = Math.max(...rList.map((x) => x.rss.sampledPeakRssMib ?? 0))
            cells.push({
              cellId: `${cli.preset}/${sourceMode}/c${concurrency}/${cacheState}/mcp`,
              sourceMode,
              arm: arm.armName,
              runtime: arm.rtName,
              cacheState,
              concurrency,
              rounds,
              offeredRequestsPerRound: rList[0].offeredCount,
              independentQualityN: q0.independentQualityN,
              hasAcceptanceLayer: arm.verify,
              candidateTop5Recall: q0.candidateTop5Recall,
              exactSupportRate: q0.exactSupportRate,
              falseAcceptanceRate: q0.falseAcceptanceRate,
              startupMsMedian: medianOf(rList.map((x) => x.startupMs)),
              offeredQpsMedian: medianOf(rList.map((x) => x.offeredQps)),
              effectiveOkQpsMedian: medianOf(rList.map((x) => x.effectiveOkQps)),
              clientElapsedMs: {
                p50: medianOf(rList.map((x) => x.clientElapsedMs.p50)),
                p95: medianOf(rList.map((x) => x.clientElapsedMs.p95)),
                p99: medianOf(rList.map((x) => x.clientElapsedMs.p99)),
              },
              serviceMs: rList[0].serviceMs
                ? {
                    p50: medianOf(rList.map((x) => x.serviceMs?.p50)),
                    p95: medianOf(rList.map((x) => x.serviceMs?.p95)),
                    p99: medianOf(rList.map((x) => x.serviceMs?.p99)),
                  }
                : null,
              queueMs: rList[0].queueMs
                ? {
                    p50: medianOf(rList.map((x) => x.queueMs?.p50)),
                    p95: medianOf(rList.map((x) => x.queueMs?.p95)),
                    p99: medianOf(rList.map((x) => x.queueMs?.p99)),
                  }
                : null,
              osPeakRssMib: maxOsRss > 0 ? Number(maxOsRss.toFixed(2)) : null,
              sampledPeakRssMib: maxSampledRss > 0 ? Number(maxSampledRss.toFixed(2)) : null,
              errorCount: totalErrors,
              perRound: rList,
            })
          }
        }
      }

      // Run unscoped default search regression protection cell (evidenceSearch=false, verifyEvidence=false) once on shared-uniform (or first mode)
      if (!cli.skipUnscoped && !cells.some((c) => c.sourceMode === 'unscoped-default') && (sourceMode === 'shared-uniform' || sourceMode === sourceModes[0])) {
        const defaultArms = Object.entries(specs).map(([rtName, spec]) => ({
          armName: rtName === 'B66' ? 'B66' : `${rtName}_off`,
          rtName,
          spec,
          extraArgs: rtName !== 'B66' && spec.capabilities?.stage_timing ? ['--stage-timing'] : [],
          instrumented: rtName !== 'B66' && Boolean(spec.capabilities?.stage_timing),
        }))
        const perDefRounds = new Map(defaultArms.map((a) => [a.armName, []]))
        for (let r = 0; r < rounds; r += 1) {
          const orderedDef = r % 2 === 0 ? defaultArms : [...defaultArms].reverse()
          for (const arm of orderedDef) {
            const built = builtByRt[arm.rtName]
            const baseQueries = built.queries
            const defReplays = Math.max(1, Math.min(replays, 8))
            const requests = []
            for (let rep = 0; rep < defReplays; rep += 1) {
              for (const bq of baseQueries) {
                requests.push({
                  queryId: `${bq.queryId}-unscoped-rep${rep}`,
                  independentId: bq.independentId,
                  arguments: bq.unscopedArgs,
                })
              }
            }
            const loadRes = await runMcpConcurrentLoad({
              nodeBin: process.execPath,
              serverEntry: join(arm.spec.root, arm.spec.entryRelpath ?? 'packages/memex-mcp/bin/server.mjs'),
              serverArgs: ['--root', built.storeRoot, '--cwd', built.wsDir, '--session', 'scale-reader', '--levels', 'l2,l3', ...arm.extraArgs],
              cwd: arm.spec.root,
              requests,
              warmupRequests: baseQueries.slice(0, 4).map((bq) => ({ arguments: bq.unscopedArgs })),
              concurrency: 1,
              requestTimeoutMs: Number(manifestRaw.request_timeout_s ?? 30) * 1000,
              rssAbortCeilingMib: rssCeilingMib,
              hasServerStageInstrumentation: arm.instrumented,
              uninstrumentedReason: arm.rtName === 'B66' ? 'unmodified_b66_baseline' : 'server_stage_timing_disabled',
            })
            const agg = aggregateScaleSamples(loadRes.samples, { wallWindowMs: loadRes.steadyStateWallMs })
            const rss = computePeakRssSummary({ sampledRssMib: loadRes.sampledRssMib, sampleIntervalMs: loadRes.sampleIntervalMs, osVmHwmMib: loadRes.osVmHwmMib })
            const quality = scoreScaleQuality(loadRes.samples, baseQueries, false)
            perDefRounds.get(arm.armName).push({
              round: r,
              startupMs: loadRes.startupMs,
              steadyStateWallMs: loadRes.steadyStateWallMs,
              resourceAborted: loadRes.resourceAborted,
              ...agg,
              rss,
              quality,
            })
          }
        }
        for (const arm of defaultArms) {
          const rList = perDefRounds.get(arm.armName)
          const q0 = rList[0].quality
          const totalErrors = rList.reduce((s, x) => s + x.errorCount, 0)
          const maxOsRss = Math.max(...rList.map((x) => x.rss.osPeakRssMib ?? 0))
          const maxSampledRss = Math.max(...rList.map((x) => x.rss.sampledPeakRssMib ?? 0))
          cells.push({
            cellId: `${cli.preset}/unscoped-default/c1/warm_process/mcp`,
            sourceMode: 'unscoped-default',
            arm: arm.armName,
            runtime: arm.rtName,
            cacheState: 'warm_process',
            concurrency: 1,
            rounds,
            offeredRequestsPerRound: rList[0].offeredCount,
            independentQualityN: q0.independentQualityN,
            hasAcceptanceLayer: false,
            candidateTop5Recall: q0.candidateTop5Recall,
            exactSupportRate: null,
            falseAcceptanceRate: null,
            startupMsMedian: medianOf(rList.map((x) => x.startupMs)),
            offeredQpsMedian: medianOf(rList.map((x) => x.offeredQps)),
            effectiveOkQpsMedian: medianOf(rList.map((x) => x.effectiveOkQps)),
            clientElapsedMs: {
              p50: medianOf(rList.map((x) => x.clientElapsedMs.p50)),
              p95: medianOf(rList.map((x) => x.clientElapsedMs.p95)),
              p99: medianOf(rList.map((x) => x.clientElapsedMs.p99)),
            },
            serviceMs: rList[0].serviceMs
              ? { p50: medianOf(rList.map((x) => x.serviceMs?.p50)), p95: medianOf(rList.map((x) => x.serviceMs?.p95)), p99: medianOf(rList.map((x) => x.serviceMs?.p99)) }
              : null,
            queueMs: rList[0].queueMs
              ? { p50: medianOf(rList.map((x) => x.queueMs?.p50)), p95: medianOf(rList.map((x) => x.queueMs?.p95)), p99: medianOf(rList.map((x) => x.queueMs?.p99)) }
              : null,
            osPeakRssMib: maxOsRss > 0 ? Number(maxOsRss.toFixed(2)) : null,
            sampledPeakRssMib: maxSampledRss > 0 ? Number(maxSampledRss.toFixed(2)) : null,
            errorCount: totalErrors,
            perRound: rList,
          })
        }
      }

      // Run 50-op mutation benchmark per runtime on shared-uniform (or first sourceMode)
      if (!cli.skipMutations && primaryMutations === null && (sourceMode === 'shared-uniform' || sourceMode === sourceModes[0])) {
        const mutByRt = {}
        for (const [rtName, spec] of Object.entries(specs)) {
          const built = builtByRt[rtName]
          const mutOut = execFileSync(
            process.execPath,
            [WORKER_SCRIPT, spec.root, 'mutate', JSON.stringify({ storeRoot: built.storeRoot, wsDir: built.wsDir })],
            { encoding: 'utf8' },
          )
          mutByRt[rtName] = JSON.parse(mutOut.trim().split('\n').pop())
        }
        const firstRt = Object.keys(mutByRt)[0]
        primaryMutations = {
          expected: mutByRt[firstRt].expected,
          executed: mutByRt[firstRt].executed,
          byRuntime: mutByRt,
        }
      }

      // Reclaim per-sourceMode temporary store directories promptly unless caller requested reuse
      if (!cli.reuseStores) {
        for (const built of Object.values(builtByRt)) {
          rmSync(built.storeRoot, { recursive: true, force: true })
        }
      }
    }

    const receipt = {
      schemaVersion: 'memex-archive-scale-v2.0',
      status: 'completed',
      generatedAt: new Date().toISOString(),
      preset: cli.preset,
      protocolVersion: manifestRaw.protocol_version ?? 'v0.67-eval-protocol-1.0',
      protocolSha256: manifestRaw.protocol_sha256 ?? null,
      nodeVersion: process.version,
      platform: `${process.platform}-${process.arch}`,
      precheck,
      runtimes: runtimeReceipts,
      storeStatsByRuntime,
      cacheStatesTested: ['warm_process', 'restarted_process_warm_fs'],
      osColdControlledStatus: { status: 'not_executed', reason: 'no_kernel_drop_caches_control_in_container' },
      corpus: primaryCorpus,
      mutationsProtocol: primaryMutations,
      cells,
    }

    validateScaleReceiptConsistency(receipt)
    const md = renderScaleReportMarkdown(receipt)
    writeFileSync(join(cli.outDir, 'scale-receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`)
    writeFileSync(join(cli.outDir, 'scale-report.md'), md)
    console.log(JSON.stringify({
      status: receipt.status,
      preset: receipt.preset,
      visibleTokens: receipt.corpus.visibleTokens,
      cellsCount: receipt.cells.length,
    }, null, 2))
  } finally {
    if (!cli.reuseStores) {
      rmSync(workRoot, { recursive: true, force: true })
    }
  }
}

await main()
