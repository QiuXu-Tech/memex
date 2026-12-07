#!/usr/bin/env node
/**
 * Deterministically merges shard receipts produced by scripts/archive-scale-v2.mjs
 * under identical runtime manifests & protocol digests into one validated receipt.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { renderScaleReportMarkdown, validateScaleReceiptConsistency } from './bench/manifest.mjs'

function parseCli(argv) {
  const shards = []
  let outDir = null
  for (let i = 2; i < argv.length; i += 1) {
    const tok = argv[i]
    if (tok === '--shard') shards.push(resolve(argv[++i]))
    else if (tok === '--out') outDir = resolve(argv[++i])
    else throw new Error(`Unknown CLI argument: ${tok}`)
  }
  if (shards.length === 0 || !outDir) {
    throw new Error('Usage: node scripts/merge-scale-shards.mjs --shard <receipt.json> [...] --out <dir>')
  }
  return { shards, outDir }
}

const { shards, outDir } = parseCli(process.argv)
const loaded = shards.map((p) => JSON.parse(readFileSync(p, 'utf8')))
const base = loaded[0]

const storeStatsByRuntime = {}
const seenCells = new Set()
const cells = []
let primaryCorpus = null
let mutationsProtocol = null

for (const doc of loaded) {
  if (doc.status !== 'completed') throw new Error(`Shard not completed: ${doc.status}`)
  if (doc.preset !== base.preset) throw new Error(`Preset mismatch: ${doc.preset} vs ${base.preset}`)
  if (JSON.stringify(doc.runtimes) !== JSON.stringify(base.runtimes)) {
    throw new Error('Runtime identity mismatch across scale shards')
  }
  Object.assign(storeStatsByRuntime, doc.storeStatsByRuntime ?? {})
  if (!primaryCorpus && doc.corpus) primaryCorpus = doc.corpus
  if (doc.storeStatsByRuntime?.['shared-uniform:C67'] && doc.corpus) {
    primaryCorpus = doc.corpus
  }
  if (doc.mutationsProtocol) {
    if (mutationsProtocol) throw new Error('Duplicate mutationsProtocol across shards')
    mutationsProtocol = doc.mutationsProtocol
  }
  for (const c of doc.cells ?? []) {
    const key = `${c.cellId}::${c.arm}`
    if (seenCells.has(key)) throw new Error(`Duplicate cell+arm across shards: ${key}`)
    seenCells.add(key)
    cells.push(c)
  }
}

if (!mutationsProtocol) {
  throw new Error('Merged scale receipt requires mutationsProtocol from shared-uniform shard')
}

const merged = {
  schemaVersion: base.schemaVersion,
  status: 'completed',
  generatedAt: new Date().toISOString(),
  preset: base.preset,
  protocolVersion: base.protocolVersion,
  protocolSha256: base.protocolSha256,
  nodeVersion: base.nodeVersion,
  platform: base.platform,
  precheck: base.precheck,
  runtimes: base.runtimes,
  storeStatsByRuntime,
  cacheStatesTested: ['warm_process', 'restarted_process_warm_fs'],
  osColdControlledStatus: base.osColdControlledStatus,
  corpus: primaryCorpus,
  mutationsProtocol,
  cells,
}

validateScaleReceiptConsistency(merged)
mkdirSync(outDir, { recursive: true })
writeFileSync(join(outDir, 'scale-receipt.json'), `${JSON.stringify(merged, null, 2)}\n`)
writeFileSync(join(outDir, 'scale-report.md'), renderScaleReportMarkdown(merged))
console.log(JSON.stringify({
  status: merged.status,
  preset: merged.preset,
  cellsCount: merged.cells.length,
  storeStatsKeys: Object.keys(merged.storeStatsByRuntime),
}, null, 2))
