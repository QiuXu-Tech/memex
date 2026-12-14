import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  CONTEXT_GOAL_SCHEMA_VERSION,
  validateThreeLayerGoalReceipt,
} from '@qiuxu/memex-core/context-goal-schema'
import { AgentMemory } from '@qiuxu/memex-core/engine'
import {
  GIB_BYTES,
  SCALE_PRESETS,
  runScaleEffectiveAssembly,
} from '../scripts/extra-context-scale-assembly.mjs'

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/extra-context-scale-assembly.mjs', import.meta.url))
const REGISTER_PATH = fileURLToPath(new URL('./register.mjs', import.meta.url))

test('smoke preset runs end-to-end with 1.0 mechanism metrics, strict 1600-token budget compliance, and valid three-layer receipt', async () => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memex-scale-test-'))
  const outJson = path.join(outDir, 'smoke.json')
  const outMd = path.join(outDir, 'smoke.md')

  try {
    const receipt = await runScaleEffectiveAssembly({
      preset: 'smoke',
      budgetTokens: 1600,
      totalMemBytesOverride: 8 * GIB_BYTES,
      outPath: outJson,
      outMdPath: outMd,
    })

    assert.equal(receipt.status, 'ok')
    assert.equal(receipt.passed, true)
    assert.equal(receipt.preset, 'smoke')
    assert.equal(receipt.schemaVersion, CONTEXT_GOAL_SCHEMA_VERSION)
    assert.equal(receipt.evaluationTier, 'offline_mechanism_only')
    assert.equal(receipt.taskLevelImprovementClaimed, false)
    assert.equal(receipt.taskGoals, null)
    assert.equal(validateThreeLayerGoalReceipt(receipt), true)

    for (const [key, val] of Object.entries(receipt.mechanismMetrics)) {
      assert.equal(val, 1.0, `Expected mechanismMetrics.${key} === 1.0`)
    }

    const c = receipt.componentMetrics
    assert.ok(c.achievedArchiveTokens >= SCALE_PRESETS.smoke.targetArchiveTokens)
    assert.ok(c.coldArchivedCount > 0)
    assert.equal(c.budgetTokens, 1600)
    assert.ok(c.maxMaterializedTokens > 0 && c.maxMaterializedTokens <= 1600)
    assert.equal(c.materializeLatencyMs.samples, 20)
    assert.equal(c.syncProjectDeltaLatencyMs.samples, 20)
    assert.ok(c.peakRssMiB > 0)

    assert.equal(JSON.parse(fs.readFileSync(outJson, 'utf8')).status, 'ok')
    assert.match(fs.readFileSync(outMd, 'utf8'), /materializeContext/)
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('100m and 200m presets fail-closed with ENVIRONMENT_INSUFFICIENT_RAM_FOR_100M_200M when RAM < 42 GiB', async () => {
  let instantiated = false
  class ForbiddenEngine {
    constructor() {
      instantiated = true
      throw new Error('Engine must not be instantiated when blocked by RAM gate')
    }
  }

  for (const preset of ['100m', '200m']) {
    const blocked = await runScaleEffectiveAssembly({
      preset,
      budgetTokens: 1600,
      totalMemBytesOverride: 8 * GIB_BYTES,
      AgentMemoryClass: ForbiddenEngine,
    })
    assert.equal(instantiated, false)
    assert.equal(blocked.status, 'blocked_insufficient_ram')
    assert.equal(blocked.passed, false)
    assert.equal(blocked.code, 'ENVIRONMENT_INSUFFICIENT_RAM_FOR_100M_200M')
    assert.equal(blocked.preset, preset)
    assert.equal(blocked.requiredRamGiB, 42)
    assert.equal(blocked.detectedRamGiB, 8)
    assert.equal(blocked.evaluationTier, 'offline_mechanism_only')
    assert.equal(blocked.taskLevelImprovementClaimed, false)
    assert.equal(blocked.taskGoals, null)
  }

  const boundary = await runScaleEffectiveAssembly({
    preset: '200m',
    totalMemBytesOverride: 42 * GIB_BYTES - 1,
    AgentMemoryClass: ForbiddenEngine,
  })
  assert.equal(boundary.code, 'ENVIRONMENT_INSUFFICIENT_RAM_FOR_100M_200M')

  if (os.totalmem() < 42 * GIB_BYTES) {
    let code = 0
    try {
      execFileSync(process.execPath, ['--import', REGISTER_PATH, SCRIPT_PATH, '--preset', '100m', '--require-pass'], { stdio: 'pipe' })
    } catch (err) {
      code = err.status
    }
    assert.equal(code, 2)
  }
})

test('preserves latestDeltaSyncRecallRate when preSync hits syncProjectDelta pagination limit', async () => {
  class PaginatedSyncMemory extends AgentMemory {
    syncProjectDelta(options = {}) {
      return super.syncProjectDelta({ ...options, limit: 2 })
    }
  }

  const receipt = await runScaleEffectiveAssembly({
    preset: 'smoke',
    budgetTokens: 1600,
    totalMemBytesOverride: 8 * GIB_BYTES,
    AgentMemoryClass: PaginatedSyncMemory,
  })

  assert.equal(receipt.status, 'ok')
  assert.equal(receipt.passed, true)
  assert.equal(receipt.mechanismMetrics.latestDeltaSyncRecallRate, 1)
  assert.equal(receipt.requiredContextCoverageRate, 1)
})
