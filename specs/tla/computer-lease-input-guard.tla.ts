// One session's guarded foreground lease, taken at most twice. The guard judges input while
// the lease lives; the session observes its signals, maybe several times during a call, and a
// later poll ends the lease, restores once and lets input pass again.
// Escape ends the lease under yield and hold, and input tagged by the engine never counts.
type Signal = "none" | "human" | "escape"
type End = "none" | "human" | "escape" | "blind" | "other"
type Pending = "none" | "human" | "escape" | "blind"

let held = false
let hold = false
let leases = 0
let restores = 0
// What the guard saw and the session has not read.
let signal: Signal = "none"
// What the session read and has not acted on.
let pending: Pending = "none"
let lost = false
let end: End = "none"
let calling = false
let interrupted = false
let userStopped = false
let humanSeen = false
let escapeSeen = false
let escapeObserved = false
let tookBack = false

export function acquire(holdPolicy: boolean) {
  if (held || leases === 2 || userStopped) return
  if (calling && interrupted) return
  tookBack = calling && (end === "human" || end === "escape" || end === "blind")
  held = true
  hold = holdPolicy
  leases += 1
  restores = 0
  signal = "none"
  pending = "none"
  lost = false
  end = "none"
  humanSeen = false
  escapeSeen = false
  escapeObserved = false
}

export function startCall() {
  if (calling) return
  calling = true
  interrupted = false
  if (!held) end = "none"
}

export function finishCall() {
  calling = false
}

export function input(kind: "escape" | "other", tagged: boolean) {
  if (!held || lost) return
  if (!tagged) {
    if (kind === "escape") escapeSeen = true
    else humanSeen = true
  }
  if (tagged) return
  if (kind === "escape") {
    signal = "escape"
    return
  }
  if (hold) return
  if (signal === "none") signal = "human"
}

export function loseGuard() {
  if (!held) return
  lost = true
}

function read() {
  if (pending === "escape") return
  if (signal !== "none") {
    if (signal === "escape") escapeObserved = true
    pending = signal
    signal = "none"
  } else if (lost && pending === "none") {
    pending = "blind"
  }
}

// The typing interrupt: the lease can only end once the backend returns.
export function observe() {
  if (!held || !calling) return
  read()
}

/** @fair */
export function poll() {
  if (!held || (signal === "none" && pending === "none" && !lost)) return
  read()
  if (pending === "escape") userStopped = true
  interrupted = true
  finish(pending)
}

// An end that is not the user's: a release, an idle lease, an activation that failed. It can come
// before anything polled, so the guard is read once more before it is disarmed.
export function otherEnd() {
  if (!held) return
  read()
  if (pending === "escape") userStopped = true
  if (pending !== "none") interrupted = true
  finish(pending === "none" ? "other" : pending)
}

export function userMessage() {
  userStopped = false
}

function finish(why: End) {
  held = false
  end = why
  restores += 1
}

export const onlyTheUserEndsByInput = () => (end !== "human" || humanSeen) && (end !== "escape" || escapeSeen)

export const holdSurvivesInput = () => !hold || end !== "human"

export const restoresExactlyOnce = () => leases === 0 || restores === (held ? 0 : 1)

export const escapeOutranksInput = () => !held || lost || !escapeSeen || escapeObserved || signal === "escape"

export const observedEscapeIsFinal = () =>
  !escapeObserved || (held ? pending === "escape" : end === "escape" || end === "none")

export const escapeIsNeverLost = () => held || lost || !escapeSeen || end === "escape" || end === "none"

export const callNeverTakesBackALease = () => !tookBack

const _ended = () => !held

/** @leadsTo _ended */
export const signalEndsTheLease = () => held && (signal !== "none" || pending !== "none")
