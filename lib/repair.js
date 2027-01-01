const INERT_TYPE = 'session/end-seed'

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function callIdOfJob(event) {
  const id = event?.data?.toolCall?.callId
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

function callIdOfResult(event) {
  const id = event?.data?.message?.toolCallId
  return typeof id === 'string' && id.length > 0 ? id : undefined
}

/**
 * Find false crash-recovery closers inserted in the middle of a turn that kept
 * executing. A normal interrupted tail is the end of the log and is left alone.
 *
 * The recognized shape is:
 *   step/start(N) -> step/end(N) -> turn/end(interrupted) -> untagged end-seed
 *   -> late job/tool result for an unpersisted tool call -> step/end(N)
 *   -> later steps of the SAME turn -> non-interrupted turn/end.
 *
 * The fix only replaces the false closers and the orphan late job/result with
 * inert, untagged `session/end-seed` markers. All real messages, advertised
 * tool calls, tool results, steps and the final completed turn remain intact,
 * and every seq number stays unchanged.
 *
 * Returns `{ replacements, findings }`; it never mutates the input.
 */
export function planFalseInterruptedCloserRepair(events) {
  if (!Array.isArray(events)) throw new TypeError('events must be an array')
  for (let i = 0; i < events.length; i++) {
    if (events[i]?.seq !== i) throw new Error(`unsupported log: event index ${i} has seq ${String(events[i]?.seq)}`)
  }
  const replacements = new Map()
  const findings = []
  for (let i = 1; i < events.length - 2; i++) {
    const end = events[i]
    if (end.type !== 'turn/end' || end.data?.reason?.kind !== 'interrupted') continue
    const closerStepEnd = events[i - 1]
    const seed = events[i + 1]
    if (closerStepEnd.type !== 'step/end') continue
    if (closerStepEnd.data?.turn !== end.data?.turn) continue
    if (seed.type !== INERT_TYPE || seed.data?.inherited === true) continue

    let finalEnd = -1
    let sawLaterStep = false
    for (let j = i + 2; j < events.length; j++) {
      const event = events[j]
      if (event.type === 'turn/start') break
      if (event.type === 'step/start' && event.data?.turn === end.data.turn
        && event.data?.step > closerStepEnd.data?.step) sawLaterStep = true
      if (event.type === 'turn/end' && event.data?.turn === end.data.turn
        && event.data?.reason?.kind !== 'interrupted') {
        finalEnd = j
        break
      }
    }
    // An interrupted turn that ended at the log tail is ordinary crash repair.
    if (finalEnd < 0 || !sawLaterStep) continue

    replacements.set(i - 1, 'false crash-recovery step/end before interrupted turn')
    replacements.set(i, 'false interrupted turn/end')
    replacements.set(i + 1, 'untagged seed marker between interrupted closer and continued turn')
    findings.push({
      turn: end.data.turn,
      step: closerStepEnd.data.step,
      seq: { closerStepEnd: i - 1, interruptedTurnEnd: i, untaggedSeed: i + 1, turnContinuesThrough: finalEnd },
    })
  }
  if (findings.length === 0) return { replacements: [], findings }

  const advertisedCalls = new Set()
  for (let i = 0; i < events.length; i++) {
    if (replacements.has(i)) continue
    if (events[i].type === 'tool/call' && typeof events[i].data?.callId === 'string') {
      advertisedCalls.add(events[i].data.callId)
    }
  }
  for (const finding of findings) {
    const start = finding.seq.untaggedSeed + 1
    const end = finding.seq.turnContinuesThrough
    for (let i = start; i < end; i++) {
      if (replacements.has(i)) continue
      const event = events[i]
      if (event.type === 'job/registered' || event.type === 'job/settled') {
        const callId = callIdOfJob(event)
        if (callId !== undefined && !advertisedCalls.has(callId)) {
          replacements.set(i, `orphan ${event.type} for unpersisted tool call ${callId}`)
        }
      } else if (event.type === 'tool/result') {
        const callId = callIdOfResult(event)
        if (callId !== undefined && !advertisedCalls.has(callId)) {
          replacements.set(i, `orphan tool/result for unpersisted tool call ${callId}`)
        }
      }
    }
  }
  return {
    replacements: [...replacements.entries()]
      .sort(([a], [b]) => a - b)
      .map(([seq, reason]) => ({ seq, reason })),
    findings,
  }
}

/**
 * Apply a replacement plan without changing seq or time. Untagged
 * `session/end-seed` markers are inert in DSH projections and display.
 */
export function applyInertReplacements(events, replacements) {
  const bySeq = new Map(replacements.map(item => [item.seq, item]))
  return events.map((event, index) => {
    const replacement = bySeq.get(index)
    if (replacement === undefined) return event
    return { type: INERT_TYPE, seq: event.seq, time: event.time, data: {} }
  })
}
