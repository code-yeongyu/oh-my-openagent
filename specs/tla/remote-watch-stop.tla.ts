// #17196. Stopping must also suppress the rest of the in-flight batch.
// One watch. Two records per callback turn or one outstanding recovery hold.
// A callback can synchronously stop its watch. An async hold can settle after stop.
let done = false
let stage = 0 // 0 active, 1 attaching, 2 resumed, 3 reading, 4 done, 5 rejected
let lateCallbacks = 0
let lateReads = 0
let held = true
let firstCallbacks = 0

function release() {
  done = true
  held = false
}

export function stop() {
  if (done || stage === 4) return
  release()
}

// WatchQueue shifts one item before calling SessionWatch.process. close() only clears future items.
function notify(first: boolean) {
  if (done) lateCallbacks += 1
  else if (first) firstCallbacks += 1
}

function startRead() {
  if (done) lateReads += 1
  stage = 3
}

export function records(stopAt: 0 | 1 | 2) {
  if (done || stage !== 0) return
  stage = 4
  notify(true)
  // agent_start, then its derived running status, then a content record.
  if (stopAt === 1) release()
  if (done) return
  notify(false)
  if (stopAt === 2) release()
  if (done) return
  notify(false)
}

export function loseAndReattach() {
  if (done || stage !== 0) return
  held = false
  stage = 1
}

// #attach completes. A hold that finishes after stop is immediately released.
export function resolveHold() {
  if (stage !== 1) return
  held = !done
  stage = 2
}

// Awaiting #attach yields once more before #reattach calls #resyncOnce.
export function continueRecovery() {
  if (stage !== 2) return
  if (done) {
    stage = 4
    return
  }
  startRead()
}

export function finishRecovery() {
  if (stage !== 3) return
  stage = 4
  if (!done) notify(true)
}

// On a relocated key the gap has not yet been reported.
export function rejectReplacement() {
  if (stage !== 1) return
  stage = 5
  if (!done) notify(true)
}

export const noCallbacksAfterStop = () => lateCallbacks === 0
export const noReadsAfterStop = () => lateReads === 0
export const stoppedHasNoHolder = () => !done || !held
export const activeBatchReachesListener = () => stage !== 4 || done || firstCallbacks === 1
export const liveRejectionNotified = () => stage !== 5 || done || firstCallbacks === 1
