// #17221. Two row lifetimes of the same ID, <=4 grants (including takeover).
// The other ID starts at generation zero and can finish at any time.
// Atomic SQLite transitions. Crashes before commit stutter. A new worker
// reads the same persisted floor. The carrier can retain any one fence.
// Only the model tracks epochs. Each request, grant or release invalidates
// all earlier holders. The SQL guard consults only generation and phase.
let phase = 0 // absent, requested, leased
let generation = 0
let floor = 0
let retired = -1
let requests = 0
let grants = 0
let epoch = 0
let attempts = 0
let deferred = false
let savedPhase = 0
let savedGeneration = 0
let savedEpoch = 0
let otherDone = false
let badWrite = false
let badRequest = false
let badRetry = false
let badReuse = false

/** @fair */
export function request() {
  if (phase !== 0 || requests === 2) return
  generation = floor
  if (generation <= retired) badReuse = true
  requests++
  attempts = 0
  phase = 1
  epoch++
}

export function retain() {
  if (phase === 0 || savedPhase !== 0) return
  savedGeneration = generation
  savedPhase = phase
  savedEpoch = epoch
}

// A retry or a wait for a person sets next_attempt_at. Abstract both
// delays to the instant the clock reaches it (store-worker.ts, startWake).
export function reachDeadline() {
  if (!deferred) return
  deferred = false
}

export function startOrTakeOver() {
  if (phase === 0 || deferred || grants === 4) return
  grants++
  generation++
  phase = 2
  epoch++
}

function retire() {
  if (floor <= generation) floor = generation + 1
  if (retired < generation) retired = generation
  deferred = false
  phase = 0
}

export function release(retry: boolean) {
  if (phase !== 2) return
  if (retry) attempts++
  if (attempts === 3) {
    retire()
  } else {
    phase = 1
    deferred = true
  }
  epoch++
}

// end may also remove a still-requested row. Fair cleanup assumes
// work eventually quiesces. Do not model unbounded owner failures.
/** @fair */
export function end() {
  if (phase === 0) return
  retire()
  epoch++
}

export function endOther() {
  if (otherDone) return
  otherDone = true
  if (floor < 1) floor = 1
}

// All writes share the compare-and-set. A saved requested fence is
// usable only by end and waitForPerson. A lease can also retryLater.
export function replay() {
  if (phase === 0 || savedPhase === 0 || savedGeneration !== generation) return
  if (savedPhase !== phase) return
  recordWrite()
}

// Foreground endpoint registration is process-local and intentionally remains outside this durable-row model.
// carrier.ts waits on that registration before it can call open_session; the model below still covers the
// durable wake fence that the resumed session uses once registration has settled.
// Only the observer knows which epoch created the retained fence.
function recordWrite() {
  if (savedEpoch === epoch) return
  if (savedPhase === 1) badRequest = true
  if (savedPhase === 2) badWrite = true
  if (savedPhase === 2 && phase === 1) badRetry = true
}

export const noStaleLeaseWrite = () => !badWrite
export const noStaleCleanup = () => !badRequest
export const preserveRetryDeadline = () => !badRetry
export const freshAfterDelete = () => !badReuse
export const floorAfterRetirement = () => floor > retired
export const waitUntilDue = () => !deferred || phase === 1
export const retryBudget = () => phase === 0 || attempts < 3
export const liveRowBeyondRetired = () => phase === 0 || generation > retired
/** @eventually */
export const cleanedUp = () => phase === 0 && requests === 2
