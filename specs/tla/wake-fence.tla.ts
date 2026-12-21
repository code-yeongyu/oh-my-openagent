// #17221. Two row lifetimes of the same ID, <=4 grants (including takeover).
// The other ID starts at generation zero and can finish at any time.
// Atomic SQLite transitions. Crashes before commit stutter. A new worker
// reads the same persisted floor. The carrier can retain any one fence.
// Only the model tracks epochs. Each request, grant or release invalidates
// all earlier holders. The SQL guard consults only generation and phase.
// #17475. While the resumed standalone foreground session holds its session file (holder: registering, then
// registered) its own control-endpoint drain admits the queued rows. The carrier leaves the requested row to that
// drain: leasing the session again would start a lease the engine refuses as held and gate that same drain (A3.1.5),
// splitting one recovery across turns. The model never leases a session this same holder owns.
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
let holder = 0 // no foreground holder here, registering, registered standalone holder
let foregroundStarted = false
let drainAdmitted = false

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

// The resumed standalone foreground session starts registering its control endpoint (session_start): it now holds
// the session and its own drain will receive the queued rows.
/** @fair */
export function registerForeground() {
  if (foregroundStarted || phase !== 1 || holder !== 0) return
  foregroundStarted = true
  holder = 1
}

// The control endpoint registered: the holder still owns the session, its drain is requested on registration.
/** @fair */
export function settleRegistration() {
  if (holder !== 1) return
  holder = 2
}

// The foreground session closed: only now is the normal wake path for another carrier open again.
export function closeForeground() {
  if (holder === 0) return
  holder = 0
}

// The holder's own control-endpoint drain: admits the queued rows in one pass. An opening lease held for the same
// session gates that drain (A3.1.5, held_draft), so it must never find the row leased here.
/** @fair */
export function drainAdmit() {
  if (holder === 0 || drainAdmitted) return
  if (phase === 2) return
  if (phase !== 1) return
  drainAdmitted = true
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
  // The foreground holder's own drain delivers its session; a wake leaves the requested row to it (busy).
  if (holder !== 0) return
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
  // Ending the requested row before the holder's drain admitted it loses the queued deliveries (#17475).
  if (phase === 1 && holder !== 0 && !drainAdmitted) return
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
export const noSelfLease = () => !(holder !== 0 && phase === 2)
export const requestHeldUntilDrain = () => !(holder !== 0 && phase === 0 && !drainAdmitted)
/** @eventually */
export const cleanedUp = () => phase === 0 && requests === 2
