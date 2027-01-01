import test from 'node:test'
import assert from 'node:assert/strict'
import { applyInertReplacements, planFalseInterruptedCloserRepair } from '../lib/repair.js'

function event(seq, type, data = {}) {
  return { type, seq, time: 1000 + seq, data }
}

function interruptedThenContinued() {
  return [
    event(0, 'turn/start', { turn: 1 }),
    event(1, 'step/start', { turn: 1, step: 1 }),
    event(2, 'tool/call', { turn: 1, step: 1, callId: 'call-before', name: 'pwsh', arguments: '{}' }),
    event(3, 'tool/result', { turn: 1, step: 1, message: { toolCallId: 'call-before' } }),
    event(4, 'step/end', { turn: 1, step: 1 }),
    event(5, 'step/start', { turn: 1, step: 2 }),
    event(6, 'step/end', { turn: 1, step: 2 }),
    event(7, 'turn/end', { turn: 1, reason: { kind: 'interrupted' } }),
    event(8, 'session/end-seed', {}),
    event(9, 'job/registered', { jobId: 'j1', toolCall: { callId: 'call-orphan' } }),
    event(10, 'job/settled', { jobId: 'j1', toolCall: { callId: 'call-orphan' }, status: 'completed' }),
    event(11, 'tool/result', { turn: 1, step: 2, message: { toolCallId: 'call-orphan' } }),
    event(12, 'step/end', { turn: 1, step: 2 }),
    event(13, 'step/start', { turn: 1, step: 3 }),
    event(14, 'tool/call', { turn: 1, step: 3, callId: 'call-after', name: 'pwsh', arguments: '{}' }),
    event(15, 'tool/result', { turn: 1, step: 3, message: { toolCallId: 'call-after' } }),
    event(16, 'step/end', { turn: 1, step: 3 }),
    event(17, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ]
}

test('plans inert replacement of false interrupted closers and orphan late job/result', () => {
  const original = interruptedThenContinued()
  const snapshot = structuredClone(original)
  const plan = planFalseInterruptedCloserRepair(original)
  assert.deepEqual(original, snapshot, 'input is not mutated')
  assert.equal(plan.findings.length, 1)
  assert.deepEqual(plan.replacements.map(item => item.seq), [6, 7, 8, 9, 10, 11])
  const repaired = applyInertReplacements(original, plan.replacements)
  for (const seq of [6, 7, 8, 9, 10, 11]) {
    assert.deepEqual(repaired[seq], { type: 'session/end-seed', seq, time: 1000 + seq, data: {} })
  }
  for (const seq of [0, 1, 2, 3, 4, 5, 12, 13, 14, 15, 16, 17]) {
    assert.deepEqual(repaired[seq], original[seq], `real activity at seq ${seq} is preserved`)
  }
})

test('leaves an ordinary interrupted tail untouched', () => {
  const events = interruptedThenContinued().slice(0, 8)
  const plan = planFalseInterruptedCloserRepair(events)
  assert.deepEqual(plan, { replacements: [], findings: [] })
})

test('refuses logs whose seq is not the zero-based event index', () => {
  const events = interruptedThenContinued()
  events[3].seq = 99
  assert.throws(() => planFalseInterruptedCloserRepair(events), /unsupported log/)
})
