// #17196. Two watches share one successful replacement on a live connection.
// Pool shutdown and connection-wide eviction are outside this schedule.
// A and B have both reserved a hold for the same entry. A may stop at any await.
// Phase 0 awaits a hold, 1 resumes the watch, 2 waits for get_state, 3 leaves recovery.
type Side = "a" | "b"
let phase = { a: 0, b: 0 }
let stopped = { a: false, b: false }
let watch = { a: false, b: false }
let reads = { a: 0, b: 0 }
let reports = { a: 0, b: 0 }
let opened = false
let refs = 2
let detached = false
let lateReads = 0
let reportsAtStop = { a: 0, b: 0 }

// The successful-response schedule assumes a serviced event loop and eventual answers.
/** @fair */
export function resolveSharedAttach() {
  if (opened) return
  opened = true
}

/** @fair */
export function acceptHold(i: Side) {
  if (!opened || phase[i] !== 0) return
  phase = { ...phase, [i]: 1 }
  if (stopped[i]) refs -= 1
  else watch = { ...watch, [i]: true }
}

function reserveRead(i: Side) {
  phase = { ...phase, [i]: 2 }
  reads = { ...reads, [i]: reads[i] + 1 }
  refs += 1
  if (stopped[i]) lateReads += 1
}

/** @fair */
export function continueRecovery(i: Side) {
  if (phase[i] !== 1 || phase.a === 0 || phase.b === 0) return
  if (stopped[i]) {
    phase = { ...phase, [i]: 3 }
    return
  }
  reserveRead(i)
}

/** @fair */
export function answerRead(i: Side) {
  if (phase[i] !== 2) return
  phase = { ...phase, [i]: 3 }
  refs -= 1
  if (!stopped[i]) reports = { ...reports, [i]: reports[i] + 1 }
}

export function stop(i: Side) {
  if (stopped[i] || (i === "b" && phase.b !== 3)) return
  reportsAtStop = { ...reportsAtStop, [i]: reports[i] }
  stopped = { ...stopped, [i]: true }
  if (!watch[i]) return
  watch = { ...watch, [i]: false }
  refs -= 1
}

/** @fair */
export function onIdle() {
  if (detached || refs !== 0) return
  detached = true
}

function reserved(i: Side) {
  return (phase[i] === 0 || watch[i] ? 1 : 0) + (phase[i] === 2 ? 1 : 0)
}

export const poolBalances = () => refs === reserved("a") + reserved("b")
export const noReadAfterStop = () => lateReads === 0
export const noReportAfterStop = () =>
  (!stopped.a || reports.a === reportsAtStop.a) && (!stopped.b || reports.b === reportsAtStop.b)
export const noStoppedWatchHeld = () => (!stopped.a || !watch.a) && (!stopped.b || !watch.b)
export const detachOnlyWhenUnheld = () => !detached || (refs === 0 && stopped.a && stopped.b)
export const survivorRetainsHold = () => phase.b === 0 || stopped.b || watch.b
export const survivorResyncs = () => phase.b !== 3 || (reports.b === 1 && reads.b === 1)
export const singleReadPerLiveWatch = () => reads.a <= 1 && reads.b <= 1

/** @eventually */
export const liveWatchRecovers = () => reports.b === 1

const _fullyDetached = () => detached && refs === 0
/** @leadsTo _fullyDetached */
export const noMoreOwners = () => stopped.a && stopped.b
