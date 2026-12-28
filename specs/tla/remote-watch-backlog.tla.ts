// #17197. The queue shifts the active read out before awaiting it.
// This projection tracks loss coverage independently of attach identity.
// remote-watch-compaction checks the order of statuses and snapshots.
// One live watch, up to three compacting batches of >256 records, optionally
// with a final status. IDs 1..3 denote retained statuses, 4 a forced read,
// 5 a later snapshot and 6 an attach end. The first snapshot only positions the watch.
// A successful read covers all discarded input up to the start of that read.
let queue: number[] = []
let batches = 0
let newest = 0
let control = 0
let controlsProcessed = 0
let active = 0
let startedThrough = 0
let recovered = 0
let closed = false
let redundant = false
let wrongStatus = false
let wrongControl = false

export function overflow(status: boolean) {
  if (closed || batches >= 3 || control === 6) return
  batches += 1
  if (status) {
    newest = batches
    queue = [...queue, newest]
  }
  let last = 0
  for (const item of queue) if (item < 4) last = item
  const others = queue.filter((item) => item > 4)
  const readsAnyway = others.length > 0
  queue = [...(last === 0 ? [] : [last]), ...others, ...(readsAnyway ? [] : [4])]
}

export function arrive(what: 5 | 6) {
  if (closed || control !== 0) return
  control = what
  queue = [...queue, what]
}

/** @fair */
export function shift() {
  if (active !== 0 || closed || queue.length === 0) return
  const item = queue[0]
  queue = queue.slice(1)
  if (item < 4) {
    if (newest !== item) wrongStatus = true
    newest = 0
    return
  }
  if (item === 4 && startedThrough === batches) redundant = true
  if (item > 4) {
    controlsProcessed += 1
    if (item !== control) wrongControl = true
  }
  startedThrough = batches
  active = item
}

/** @fair */
export function reply() {
  if (active === 0) return
  active = 0
  if (!closed) recovered = startedThrough
}

export function stop() {
  if (closed) return
  closed = true
  queue = []
  newest = 0
}

export const onePendingForcedRead = () => queue.filter((x) => x === 4).length <= 1
export const eachForcedReadCoversNewLoss = () => !redundant
export const latestStatusRetained = () => !wrongStatus && (newest === 0 || queue.includes(newest))
export const preserveControl = () =>
  !wrongControl &&
  controlsProcessed <= 1 &&
  (closed || control === 0 || queue.includes(control) || controlsProcessed === 1)
export const pendingLossIsCovered = () => closed || batches === startedThrough || queue.some((x) => x >= 4)
export const noPrematureRecovery = () => recovered <= startedThrough && startedThrough <= batches
export const closedQueueIsEmpty = () => !closed || queue.length === 0
/** @always */
export const noReportAfterStop = (before: { closed: boolean; recovered: number }) =>
  !before.closed || before.recovered === recovered
const _done = () => closed || (recovered === batches && !active && queue.length === 0)
/** @leadsTo _done */
export const eventuallyDrained = () => !closed && (queue.length !== 0 || active !== 0)
/** @always */
export const compactedControlsOwnRecovery = (before: { batches: number }) =>
  batches === before.batches || !queue.some((x) => x > 4) || !queue.includes(4)
