// #17197 and #17199. After the initial attach, up to three overflows,
// optional final status per overflow, up to two replacement snapshots.
// Items encode -id snapshot, 0 forced read, +id status on attach id. A queue
// contains at most one status, whose sequence is stored separately.
// Reads complete successfully and cover losses up to their start.
// Watch draining and read replies are weakly fair. A later replay
// repeats the most recent status on the current attach after a drain.
let incoming = 1
let applied = 1
let positioned = 1
let queued: number[] = []
let batches = 0
let queuedSeq = 0
let lastStatus = 0
let lastOwner = 0
let reported: number[] = []
let high = 0
let busy = false
let started = 0
let recovered = 0
let overtake = false
let redundant = false
let replayed = false
let quiet = false

export function replace() {
  if (quiet || incoming >= 3) return
  incoming++
  queued = [...queued, -incoming]
}

export function overflow(status: boolean) {
  if (quiet || batches >= 3) return
  batches++
  if (status) {
    queuedSeq = batches
    lastStatus = batches
    lastOwner = incoming
    queued = [...queued, incoming]
  }
  let kept: number[] = []
  let statusIndex = 0
  let newest = 0
  for (const item of queued) {
    if (item > 0) {
      newest = item
      statusIndex = kept.length
    } else if (item < 0) kept = [...kept, item]
  }
  if (!kept.length) kept = [0]
  queued = newest === 0 ? kept : [...kept.slice(0, statusIndex), newest, ...kept.slice(statusIndex)]
}

function consume(owner: number, seq: number) {
  if (owner !== applied) overtake = true
  if (owner !== positioned) {
    positioned = owner
    high = 0
  }
  if (seq <= high) return
  high = seq
  reported = [...reported, seq]
}

export function replay() {
  if (quiet || replayed || busy || queued.length || lastOwner !== incoming) return
  replayed = true
  consume(incoming, lastStatus)
}

export function quiesce() {
  quiet = true
}

/** @fair */
export function shift() {
  if (busy || !queued.length) return
  const item = queued[0]
  queued = queued.slice(1)
  if (item > 0) {
    consume(item, queuedSeq)
    queuedSeq = 0
    return
  }
  if (item < 0) {
    positioned = -item
    applied = -item
    high = 0
  } else if (started === batches) redundant = true
  started = batches
  busy = true
}

/** @fair */
export function reply() {
  if (!busy) return
  recovered = started
  busy = false
}

export const snapshotFirst = () => !overtake
export const oneForcedRead = () => queued.filter((x) => x === 0).length <= 1
export const oneStatus = () => queued.filter((x) => x > 0).length === (queuedSeq === 0 ? 0 : 1)
export const currentOwner = () => positioned === applied
export const noDuplicateRead = () => !redundant
export const noDuplicateStatus = () => reported.every((x, i) => reported.indexOf(x) === i)
export const orderedStatuses = () => reported.every((x, i) => i === 0 || x > reported[i - 1])
export const noLostStatus = () => !lastStatus || queuedSeq === lastStatus || reported.includes(lastStatus)
export const snapshotsPreserved = () => applied + queued.filter((x) => x < 0).length === incoming
export const pendingLossCovered = () => started === batches || queued.some((x) => x <= 0)
export const recoveryBound = () => recovered <= started && started <= batches
const _drained = () =>
  !busy &&
  !queued.length &&
  recovered === batches &&
  applied === incoming &&
  (!lastStatus || reported.includes(lastStatus))
/** @leadsTo _drained */
export const drainAfterQuiet = () => quiet
