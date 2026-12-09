import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as core from '@qiuxu/memex-core'
import * as seam from '@qiuxu/memex-seam'

const {
  TextAccumulator,
  buildColdCompressionEntry,
  isMemoryRecordVisible,
  requireRawSourceContextEvent,
  resolveArchivedEventSequence,
} = core

test('core and seam re-export all 5 unified domain primitives identically', () => {
  assert.equal(seam.TextAccumulator, TextAccumulator)
  assert.equal(seam.isMemoryRecordVisible, isMemoryRecordVisible)
  assert.equal(seam.resolveArchivedEventSequence, resolveArchivedEventSequence)
  assert.equal(seam.requireRawSourceContextEvent, requireRawSourceContextEvent)
  assert.equal(seam.buildColdCompressionEntry, buildColdCompressionEntry)
})

test('TextAccumulator assembles out-of-order text-delta chunks and lets block-end override', () => {
  const acc = new TextAccumulator()
  acc.push({ type: 'text-delta', index: 1, text: 'world' })
  acc.push({ type: 'text-delta', index: 0, text: 'hel' })
  acc.push({ type: 'text-delta', index: 0, text: 'lo ' })
  assert.equal(acc.text(), 'hello world')
  acc.push({ type: 'block-end', index: 0, block: { type: 'text', text: 'HELLO ' } })
  assert.equal(acc.text(), 'HELLO world')
})

test('isMemoryRecordVisible enforces workspaceKey, level flags, and non-empty sessionId isolation', () => {
  const wsRec = { workspaceKey: 'ws_1', scope: 'workspace', sessionId: '' }
  const sessRec = { workspaceKey: 'ws_1', scope: 'session', sessionId: 's_a' }

  assert.equal(isMemoryRecordVisible(undefined, { workspaceKey: 'ws_1', sessionId: 's_a', levels: { l2: true, l3: true } }), false)
  assert.equal(isMemoryRecordVisible(wsRec, { workspaceKey: 'ws_2', sessionId: 's_a', levels: { l2: true, l3: true } }), false)
  assert.equal(isMemoryRecordVisible(wsRec, { workspaceKey: 'ws_1', levels: { l2: true, l3: false } }), false)
  assert.equal(isMemoryRecordVisible(wsRec, { workspaceKey: 'ws_1', levels: { l2: false, l3: true } }), true)

  assert.equal(isMemoryRecordVisible(sessRec, { workspaceKey: 'ws_1', sessionId: 's_b', levels: { l2: true, l3: true } }), false)
  assert.equal(isMemoryRecordVisible(sessRec, { workspaceKey: 'ws_1', sessionId: 's_a', levels: { l2: false, l3: true } }), false)
  assert.equal(isMemoryRecordVisible(sessRec, { workspaceKey: 'ws_1', sessionId: '', levels: { l2: true, l3: true } }), false)
  assert.equal(isMemoryRecordVisible(sessRec, { workspaceKey: 'ws_1', sessionId: 's_a', levels: { l2: true, l3: false } }), true)
})

test('resolveArchivedEventSequence and requireRawSourceContextEvent validate 1-based bounds and rawEvent attachment', () => {
  const rec = { provenance: { shadowedSeqs: [10, 20, undefined] } }
  assert.equal(resolveArchivedEventSequence(rec, 1), 10)
  assert.equal(resolveArchivedEventSequence(rec, 2), 20)
  for (const bad of [0, -1, 1.5, 3, 4, NaN]) {
    assert.throws(() => resolveArchivedEventSequence(rec, bad), /memory_open: source event index is unavailable/)
  }

  const rawEv = { sequence: 20, attachments: [{ note: 'x' }, { rawEvent: { role: 'user' } }] }
  assert.equal(requireRawSourceContextEvent([{ sequence: 20, attachments: [] }, rawEv]), rawEv)
  assert.throws(() => requireRawSourceContextEvent([]), /memory_open: raw source event is unavailable/)
  assert.throws(() => requireRawSourceContextEvent([{ sequence: 20, attachments: [{}] }]), /memory_open: raw source event is unavailable/)
})

test('buildColdCompressionEntry resolves level from scope or level and rejects mismatched inputs', () => {
  assert.deepEqual(
    buildColdCompressionEntry({ sessionId: 's1', scope: 'session', beforeHot: 1200, afterHot: 400, coldMovedCount: 3 }),
    { sessionId: 's1', level: 'l2', strategy: 'cold', beforeHot: 1200, afterHot: 400, coldMoved: 3, digests: 0, llmCalls: 0, errors: [] },
  )
  assert.deepEqual(
    buildColdCompressionEntry({ sessionId: 's1', level: 'l3', beforeHot: 5000, afterHot: undefined, coldMovedCount: 8 }),
    { sessionId: 's1', level: 'l3', strategy: 'cold', beforeHot: 5000, afterHot: 0, coldMoved: 8, digests: 0, llmCalls: 0, errors: [] },
  )
  assert.throws(() => buildColdCompressionEntry({ level: 'l1' }), TypeError)
  assert.throws(() => buildColdCompressionEntry({ level: 'l2', scope: 'workspace' }), TypeError)
  assert.throws(() => buildColdCompressionEntry({}), TypeError)
})
