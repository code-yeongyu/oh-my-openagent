// #17198. A late SessionWatch must see the active snapshot before its record suffix.
// Capacity 3 models the first discard and repeated discards. Two snapshot IDs,
// at most 4 pending events before the first snapshot, 4 record events per ID.
// -1/-2 encode snapshot IDs, 0 pending, 1..4 record seq, 5 detached.
// A late watch joins synchronously. The owner input and live watch drain
// serially, so no queue shedding or in-flight get_state is needed for this bug.
const CAP = 3
let history: number[] = []
let id = 0
let last = 0
let pending = 0
let ended = false
let joined = false
let watchId = 0
let watchSeq = 0
let freshReads = 0
let expectedReads = 0
let duplicate = false
let retried = false
let lostLive = false

function append(item: number) {
  history = [...history, item]
  if (history.length > CAP) {
    history = history[0] < 0 ? [history[0], ...history.slice(2)] : history.slice(1)
  }
}

export function waitForSnapshot() {
  if (ended || id !== 0 || pending === 4) return
  pending += 1
  append(0)
}

export function snapshot() {
  if (ended || id === 2) return
  if (joined) {
    if (id > 0) expectedReads += 1
    if (watchId > 0) freshReads += 1
    watchId = id + 1
    watchSeq = 0
  }
  id += 1
  last = 0
  history = [-id]
}

export function record() {
  if (ended || id === 0 || last === 4) return
  last += 1
  append(last)
  if (!joined) return
  if (watchId !== id) {
    watchId = id
    watchSeq = 0
  }
  if (last <= watchSeq) lostLive = true
  else watchSeq = last
}

export function listen() {
  if (ended || joined) return
  joined = true
  for (const item of history) {
    if (item < 0) {
      watchId = -item
      watchSeq = 0
    } else if (item > watchSeq) watchSeq = item
  }
}

export function retryLast() {
  if (ended || !joined || last === 0 || retried) return
  retried = true
  if (watchId !== id) {
    watchId = id
    watchSeq = 0
  }
  if (last > watchSeq) duplicate = true
  watchSeq = last
  // No future subscribers. Retrying this frame does not advance the source.
  append(last)
}

export function detach() {
  if (ended) return
  ended = true
  append(5)
}

export const bounded = () => history.length <= CAP
export const snapshotIsFirst = () => id === 0 || history[0] === -id
export const noOldSnapshot = () => history.every((x) => x >= 0 || x === -id)
export const detachIsLast = () => !ended || history[history.length - 1] === 5
export const orderedTail = () => history.every((x, i) => i === 0 || history[i - 1] <= x)
export const newestRetained = () => ended || last === 0 || history[history.length - 1] === last
export const fullSuffix = () =>
  id === 0 ||
  ended ||
  retried ||
  (history.length === Math.min(CAP, last + 1) && (last < 2 || history[history.length - 2] === last - 1))
export const watchPositioned = () => !joined || (watchId === id && watchSeq === last)
export const readOncePerReplacement = () => freshReads === expectedReads
export const noDuplicateDelivery = () => !duplicate
export const noMissingLive = () => !lostLive
/** @always */
export const noDeliveryAfterEnd = (prev: { ended: boolean; watchSeq: number; freshReads: number }) =>
  !prev.ended || (watchSeq === prev.watchSeq && prev.freshReads === freshReads)
