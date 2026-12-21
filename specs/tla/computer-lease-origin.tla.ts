// A foreground lease snapshots the desktop origin (focus and two display Spaces).
// Only a verified activation advances `expected`; a restore that still writes a component
// reports restored/failed, never user_moved_on; idle expiry during the call unwinds the lease,
// and the call must re-acquire and visit again before it can send.
type Val = "base" | "lease" | "user"
type Phase = "start" | "held" | "visited" | "unwound" | "sent" | "refused" | "done"
type Status = "none" | "restored" | "failed" | "user_moved_on"

let phase: Phase = "start"
let frontOrig: Val = "base"
let frontExp: Val = "base"
let frontObs: Val = "base"
let keyOrig: Val = "base"
let keyExp: Val = "base"
let keyObs: Val = "base"
let d1Orig: Val = "base"
let d1Exp: Val = "base"
let d1Obs: Val = "base"
let d2Orig: Val = "base"
let d2Exp: Val = "base"
let d2Obs: Val = "base"
let idle = false
let visitAttempted = false
let unverified = false
let visitedInLease = false
let reacquired = false
let sent = false
let focusAttempted = false
let focusSucceeded = false
let focusStatus: Status = "none"
let spaceAttempted = false
let spaceSucceeded = false
let spaceStatus: Status = "none"
let userFront = false
let userSpace = false

function snapshot() {
  frontOrig = frontObs
  frontExp = frontObs
  keyOrig = keyObs
  keyExp = keyObs
  d1Orig = d1Obs
  d1Exp = d1Obs
  d2Orig = d2Obs
  d2Exp = d2Obs
  idle = false
  visitAttempted = false
  unverified = false
  visitedInLease = false
  sent = false
  focusAttempted = false
  focusSucceeded = false
  focusStatus = "none"
  spaceAttempted = false
  spaceSucceeded = false
  spaceStatus = "none"
  userFront = false
  userSpace = false
}

/** @fair */
export function acquire() {
  if (phase !== "start") return
  snapshot()
  reacquired = false
  phase = "held"
}

export function visit(verified: boolean, spaceLanded: boolean) {
  if (phase !== "held" || visitAttempted) return
  visitAttempted = true
  frontObs = "lease"
  keyObs = "lease"
  if (spaceLanded) {
    d1Obs = "lease"
    d2Obs = "lease"
  }
  if (!verified) {
    unverified = true
    return
  }
  unverified = false
  frontExp = "lease"
  keyExp = "lease"
  if (spaceLanded) {
    d1Exp = "lease"
    d2Exp = "lease"
    visitedInLease = true
    phase = "visited"
  }
}

export function moveFront() {
  if (phase !== "visited" || sent) return
  frontObs = "user"
  userFront = true
}

export function moveSpace() {
  if (phase !== "visited" || sent) return
  d1Obs = "user"
  userSpace = true
}

export function idlePasses() {
  if (phase !== "held" && phase !== "visited" && phase !== "sent") return
  idle = true
}

// A readmit during the call reconciles the idle window and ends the lease.
export function readmit(restoreOk: boolean) {
  if (!idle || (phase !== "held" && phase !== "visited")) return
  finish(restoreOk)
  phase = "unwound"
}

export function reacquire() {
  if (phase !== "unwound" || reacquired) return
  snapshot()
  reacquired = true
  phase = "held"
}

export function refuse() {
  if (phase !== "unwound" || !reacquired) return
  phase = "refused"
}

export function send() {
  if (phase !== "visited" || idle || sent) return
  sent = true
  phase = "sent"
}

export function release(restoreOk: boolean) {
  if (phase !== "held" && phase !== "visited" && phase !== "sent") return
  finish(restoreOk)
  phase = "done"
}

function finish(restoreOk: boolean) {
  const focusAttempt =
    (frontObs === frontExp && frontOrig !== frontObs) ||
    (keyObs === keyExp && keyOrig !== keyObs)
  const focusMoved = frontObs !== frontExp || keyObs !== keyExp
  const spaceAttempt =
    (d1Obs === d1Exp && d1Orig !== d1Obs) ||
    (d2Obs === d2Exp && d2Orig !== d2Obs)
  const spaceMoved = d1Obs !== d1Exp || d2Obs !== d2Exp
  focusAttempted = focusAttempt
  focusSucceeded = focusAttempt && restoreOk
  if (focusAttempt) {
    focusStatus = restoreOk ? "restored" : "failed"
    if (restoreOk && frontObs === frontExp && frontOrig !== frontObs) frontObs = frontOrig
    if (restoreOk && keyObs === keyExp && keyOrig !== keyObs) keyObs = keyOrig
  } else if (focusMoved) {
    focusStatus = "user_moved_on"
  } else {
    focusStatus = "none"
  }
  spaceAttempted = spaceAttempt
  spaceSucceeded = spaceAttempt && restoreOk
  if (spaceAttempt) {
    spaceStatus = restoreOk ? "restored" : "failed"
    if (restoreOk && d1Obs === d1Exp && d1Orig !== d1Obs) d1Obs = d1Orig
    if (restoreOk && d2Obs === d2Exp && d2Orig !== d2Obs) d2Obs = d2Orig
  } else if (spaceMoved) {
    spaceStatus = "user_moved_on"
  } else {
    spaceStatus = "none"
  }
}

export const unverifiedKeepsExpected = () =>
  !unverified ||
  (frontExp === frontOrig && keyExp === keyOrig && d1Exp === d1Orig && d2Exp === d2Orig)

export const restoreIsReported = () =>
  (!focusAttempted || focusStatus !== "user_moved_on") &&
  (!spaceAttempted || spaceStatus !== "user_moved_on") &&
  (!focusAttempted || focusStatus === (focusSucceeded ? "restored" : "failed")) &&
  (!spaceAttempted || spaceStatus === (spaceSucceeded ? "restored" : "failed"))

export const restoreLeavesOwnedOrigin = () =>
  (!focusAttempted ||
    !focusSucceeded ||
    ((frontObs !== frontExp || frontObs === frontOrig) &&
      (keyObs !== keyExp || keyObs === keyOrig))) &&
  (!spaceAttempted ||
    !spaceSucceeded ||
    ((d1Obs !== d1Exp || d1Obs === d1Orig) && (d2Obs !== d2Exp || d2Obs === d2Orig)))

export const userMovesArePreserved = () =>
  (!userFront || frontObs === "user") && (!userSpace || d1Obs === "user")

export const sendRequiresVisit = () => !sent || visitedInLease
