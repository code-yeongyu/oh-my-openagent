// The Windows lease input guard: two hooks answered by one thread, a watcher of that thread's beat,
// and a session that may be too busy to ever poll. A lost or ended guard gives the input back
// without the session, and the engine cannot act once the user ended the lease.
type Thread = "answers" | "away" | "back" | "ended"
type Phase = "guarding" | "yielded" | "overdue" | "stopped"

let armed = false
let hold = false
let leases = 0
let hooked = false
let closed = false
let thread: Thread = "ended"
let phase: Phase = "guarding"
let escape = false
let human = false

let escapeSeen = false
let keptAfterEscape = false
let keptByClosedGuard = false
let engineActedAfterEnd = false
let calledHealthy = false

export function arm(holdPolicy: boolean) {
  if (armed || leases === 2) return
  armed = true
  hold = holdPolicy
  leases += 1
  hooked = true
  closed = false
  thread = "answers"
  phase = "guarding"
  escape = false
  human = false
  escapeSeen = false
}

// Windows asks the hooks only while they are in and their thread runs.
const asks = () => hooked && (thread === "answers" || thread === "back")

function withhold() {
  if (escapeSeen) keptAfterEscape = true
  if (closed) keptByClosedGuard = true
}

export function userInput(isEscape: boolean) {
  if (!asks() || closed) return
  if (phase === "stopped" || (phase === "overdue" && !isEscape)) return
  withhold()
  if (isEscape) {
    escapeSeen = true
    escape = true
    phase = "stopped"
    return
  }
  if (phase === "guarding" && !hold) {
    human = true
    phase = "yielded"
  }
}

export function enginePress() {
  if (!asks() || closed) return
  if (phase !== "guarding") return
  if (escapeSeen || human) engineActedAfterEnd = true
}

/** @fair */
export function restoreIsOverdue() {
  if (phase !== "yielded") return
  phase = "overdue"
}

export function threadStalls() {
  if (thread === "answers") thread = "away"
}

export function threadComesBack() {
  if (thread === "away") thread = "back"
}

export function threadEnds() {
  if (thread === "ended") return
  thread = "ended"
  hooked = false
}

/** @fair */
export function watcherSeesTheLoss() {
  if (closed || thread === "answers") return
  closed = true
  hooked = false
}

export function poll() {
  if (!armed) return
  if (escape) {
    escape = false
    disarm()
    return
  }
  if (human) {
    human = false
    disarm()
    return
  }
  if (closed) {
    disarm()
    return
  }
  if (closed) calledHealthy = true
}

export function release() {
  if (armed) disarm()
}

function disarm() {
  armed = false
  closed = true
  hooked = false
  thread = "ended"
}

export const hooksLiveOnlyUnderALease = () => armed || !hooked

export const escapeGivesTheInputBack = () => !keptAfterEscape

export const aClosedGuardKeepsNothing = () => !keptByClosedGuard && (!closed || !hooked)

export const theEngineStopsWithTheLease = () => !engineActedAfterEnd

export const aLostGuardIsNeverHealthy = () => !calledHealthy

const _hooksAreOut = () => !hooked

/** @leadsTo _hooksAreOut */
export const awayThreadLosesItsHooks = () => hooked && (thread === "away" || thread === "back")

const _inputPasses = () => !hooked || phase !== "yielded"

/** @leadsTo _inputPasses */
export const aBusySessionCannotKeepTheInput = () => hooked && phase === "yielded"
