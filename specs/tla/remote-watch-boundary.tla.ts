// #17199. A watch starts at snapshot 1. At most two replacements and one compacting
// batch with a final session_status per generation. The same sequence
// number is legal in a new generation. A single repeated status may
// follow a drained batch. A negative ID marks a snapshot, zero forces a read,
// and a positive ID marks the final status at sequence 257. Overflow discards the other records.
// Allow intervening forced reads to isolate ordering from coalescing.
// The discovery read always answers. A serviced watch drains fairly.
let incoming = 1
let positioned = 1
let applied = 1
let seq = 0
let queue: number[] = []
let sent: number[] = []
let callbacks: number[] = []
let busy = false
let reads = 0
let snapshots = 0
let replayed = false
let controlOvertaken = false
let missing = false
let stable = false

export function replace() {
  if (incoming >= 3 || stable) return
  incoming += 1
  queue = [...queue, -incoming]
}

export function burst() {
  if (sent.includes(incoming) || stable) return
  sent = [...sent, incoming]
  queue = [...queue, incoming]
  const controls = queue.filter((x) => x <= 0)
  if (!controls.some((x) => x < 0)) controls.push(0)
  queue = controls.some((x) => x < 0) ? [...controls, incoming] : [incoming, ...controls]
}

function record(id: number) {
  if (positioned !== id) {
    positioned = id
    seq = 0
  }
  if (seq >= 257) return
  seq = 257
  if (id !== applied) controlOvertaken = true
  callbacks = [...callbacks, id]
}

export function replay() {
  if (stable || replayed || busy || queue.length || !sent.includes(incoming)) return
  replayed = true
  record(incoming)
}

export function quiet() {
  stable = true
}

/** @fair */
export function shift() {
  if (busy || !queue.length) return
  const item = queue[0]
  queue = queue.slice(1)
  if (item > 0) {
    record(item)
    return
  }
  if (item < 0) {
    positioned = -item
    applied = -item
    seq = 0
    snapshots += 1
  }
  busy = true
  reads += 1
}

/** @fair */
export function readDone() {
  if (!busy) return
  busy = false
  if (!queue.length && sent.includes(incoming) && !callbacks.includes(incoming)) missing = true
}

export const snapshotBeforeNewRecords = () => !controlOvertaken
export const atMostOncePerAttach = () => callbacks.every((x, i) => callbacks.indexOf(x) === i)
export const preserveReplacementOrder = () =>
  applied === 1 + snapshots && snapshots + queue.filter((x) => x < 0).length === incoming - 1
export const neverInventStatus = () => callbacks.every((id) => sent.includes(id))
export const noRollback = () => callbacks.every((id, i) => !i || id >= callbacks[i - 1])
export const retainNewest = () =>
  !missing && (!sent.includes(incoming) || callbacks.includes(incoming) || queue.includes(incoming))
export const freshReadPerSnapshot = () => reads >= snapshots
export const queueBound = () => queue.filter((x) => x > 0).length <= 1
const _drained = () =>
  !queue.length &&
  !busy &&
  positioned === incoming &&
  applied === incoming &&
  (!sent.includes(incoming) || callbacks.includes(incoming))
/** @leadsTo _drained */
export const afterQuiescence = () => stable
