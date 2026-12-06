import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { AgentMemory } from '../packages/memex-core/lib/engine.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const B66_COMMIT = '3bbd1c3ad983fe1f5cbbcb4656e0c0e18687c195'
const BACKUP_SCRIPT = join(REPO_ROOT, 'scripts/memory-backup.mjs')

function runNode(args, cwd = REPO_ROOT, expectZero = true) {
  const res = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 30_000 })
  if (expectZero) assert.equal(res.status, 0, `${res.stderr}\n${res.stdout}`)
  return res
}

function hashRecordFiles(storeRoot) {
  const out = new Map()
  for (const sub of ['records', 'cold']) {
    const dir = join(storeRoot, sub)
    if (!fs.existsSync(dir)) continue
    const walk = (cur) => {
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = join(cur, entry.name)
        if (entry.isDirectory()) walk(full)
        else {
          out.set(relative(storeRoot, full), createHash('sha256').update(fs.readFileSync(full)).digest('hex'))
        }
      }
    }
    walk(dir)
  }
  return out
}

test('T11: real v0.66.0 store upgrades cleanly to v0.67.0 preserving hot/cold SHA-256, repairs dropped index, and supports isolated rollback', () => {
  const temp = fs.mkdtempSync(join(tmpdir(), 'memex-v066-upgrade-'))
  try {
    // 1. Materialize genuine v0.66.0 @qiuxu/memex-core from pinned commit 3bbd1c3ad9
    const b66Dir = join(temp, 'b66')
    fs.mkdirSync(b66Dir, { recursive: true })
    const archiveTar = join(temp, 'b66.tar')
    const gitRes = spawnSync('git', ['archive', '--format=tar', '-o', archiveTar, B66_COMMIT, 'packages/memex-core'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
    assert.equal(gitRes.status, 0, gitRes.stderr)
    assert.equal(spawnSync('tar', ['-xf', archiveTar, '-C', b66Dir], { encoding: 'utf8' }).status, 0)

    const storeRoot = join(temp, 'live-store')
    const wsDir = join(temp, 'workspace')
    const backupDir = join(temp, 'backup-v066')
    const rollbackRoot = join(temp, 'rollback-v066')
    fs.mkdirSync(wsDir, { recursive: true })

    // Seed store using authentic v0.66.0 AgentMemory
    const seedScript = `
      import { AgentMemory } from ${JSON.stringify(join(b66Dir, 'packages/memex-core/lib/engine.js'))};
      const mem = new AgentMemory({ root: ${JSON.stringify(storeRoot)}, cwd: ${JSON.stringify(wsDir)}, sessionId: 'upg-sess', levels: ['l2', 'l3'] });
      const hot = mem.write({
        id: 'mem_v066_hot',
        kind: 'decision',
        title: 'v0.66 hot routing decision',
        summary: 'Keep TLS 1.3 ingress strict',
        body: 'Authentic v0.66 hot record body with identifier port-8443.',
        scope: 'workspace',
        provenance: { evidence: { source: 'doc://v066/tls', version: 'rev-1' } }
      });
      const cold = mem.write({
        id: 'mem_v066_cold',
        kind: 'fact',
        title: 'v0.66 cold archived fact',
        summary: 'Cold snapshot checksum',
        body: 'Authentic v0.66 cold body with identifier snap-7721.',
        scope: 'workspace',
        provenance: { evidence: { source: 'doc://v066/snap', version: 'rev-2' } }
      });
      mem.store.archiveCold(cold.id);
      mem.close();
    `
    runNode(['--input-type=module', '-e', seedScript])

    const preUpgradeHashes = hashRecordFiles(storeRoot)
    assert.equal(preUpgradeHashes.size, 2)

    // 2. Take verified backup prior to upgrade
    runNode(['--import', './test/register.mjs', BACKUP_SCRIPT, 'backup', '--root', storeRoot, '--out', backupDir])
    runNode(['--import', './test/register.mjs', BACKUP_SCRIPT, 'verify', '--dir', backupDir])

    // 3. Upgrade in place by opening under v0.67.0 AgentMemory
    const memV67First = new AgentMemory({ root: storeRoot, cwd: wsDir, sessionId: 'upg-sess', levels: ['l2', 'l3'] })
    assert.equal(memV67First.openReceipt.fastPath, false, 'first v0.67 open on v0.66 DB runs schema stamp')
    assert.equal(memV67First.open({ id: 'mem_v066_hot' })?.body, 'Authentic v0.66 hot record body with identifier port-8443.')
    assert.equal(memV67First.open({ id: 'mem_v066_cold' })?.body, 'Authentic v0.66 cold body with identifier snap-7721.')
    const verSearch = memV67First.search({
      query: 'What identifier does the v0.66 cold body carry for snap-7721?',
      source: 'doc://v066/snap',
      evidenceSearch: true,
      verifyEvidence: true,
    })
    assert.equal(verSearch.hits[0]?.id, 'mem_v066_cold')
    memV67First.close()

    // Hot and cold markdown record bytes/SHA-256 must be 100% unchanged after upgrade
    const postUpgradeHashes = hashRecordFiles(storeRoot)
    assert.deepEqual(postUpgradeHashes, preUpgradeHashes, 'upgrade must not alter hot or cold markdown file bytes')

    // Second open takes zero-write fastPath
    const memV67Second = new AgentMemory({ root: storeRoot, cwd: wsDir, sessionId: 'upg-sess', levels: ['l2', 'l3'] })
    assert.equal(memV67Second.openReceipt.fastPath, true)
    assert.equal(memV67Second.openReceipt.writesDuringOpen, 0)
    memV67Second.close()

    // 4. Simulate dropped index -> v0.67 automatically repairs it on reopen
    const rawDb = new DatabaseSync(join(storeRoot, 'index.db'))
    rawDb.exec('DROP INDEX records_evidence_source_index')
    rawDb.close()
    const memRepaired = new AgentMemory({ root: storeRoot, cwd: wsDir, sessionId: 'upg-sess', levels: ['l2', 'l3'] })
    assert.equal(memRepaired.openReceipt.fastPath, false)
    // Write a new post-upgrade record in the active v0.67 store
    memRepaired.write({
      id: 'mem_post_upgrade_new',
      kind: 'fact',
      title: 'Post-upgrade v0.67 fact',
      summary: 'Written after upgrading to v0.67',
      body: 'Post-upgrade content that must not be overwritten during rollback.',
      scope: 'workspace',
    })
    memRepaired.close()

    // 5. Rollback drill: refuse overwriting non-empty active store without --force; restore into separate rollbackRoot
    const refusedOverwrite = runNode(
      ['--import', './test/register.mjs', BACKUP_SCRIPT, 'restore', '--dir', backupDir, '--to', storeRoot],
      REPO_ROOT,
      false,
    )
    assert.notEqual(refusedOverwrite.status, 0, 'restore must refuse overwriting non-empty active store')

    runNode(['--import', './test/register.mjs', BACKUP_SCRIPT, 'restore', '--dir', backupDir, '--to', rollbackRoot])
    assert.deepEqual(hashRecordFiles(rollbackRoot), preUpgradeHashes)

    // Verify authentic v0.66.0 code opens the rolled-back store cleanly
    const verifyRollbackScript = `
      import assert from 'node:assert/strict';
      import { AgentMemory } from ${JSON.stringify(join(b66Dir, 'packages/memex-core/lib/engine.js'))};
      const mem = new AgentMemory({ root: ${JSON.stringify(rollbackRoot)}, cwd: ${JSON.stringify(wsDir)}, sessionId: 'upg-sess', levels: ['l2', 'l3'] });
      assert.equal(mem.open({ id: 'mem_v066_hot' })?.body, 'Authentic v0.66 hot record body with identifier port-8443.');
      assert.equal(mem.open({ id: 'mem_v066_cold' })?.body, 'Authentic v0.66 cold body with identifier snap-7721.');
      assert.equal(mem.open({ id: 'mem_post_upgrade_new' }), undefined);
      mem.close();
    `
    runNode(['--input-type=module', '-e', verifyRollbackScript])

    // And the post-upgrade write remains preserved in storeRoot
    const checkPreserved = new AgentMemory({ root: storeRoot, cwd: wsDir, sessionId: 'upg-sess', levels: ['l2', 'l3'] })
    assert.equal(
      checkPreserved.open({ id: 'mem_post_upgrade_new' })?.body,
      'Post-upgrade content that must not be overwritten during rollback.',
    )
    checkPreserved.close()
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})
