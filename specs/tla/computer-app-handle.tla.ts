// Computer Use app handle. One session asks for one app by name up to three times while the call can be cancelled,
// and while the app, its window, the permissions or the turn can change under a handle it already holds.
// Models crates/omo-computer-session/src/apps/ (get, bind, release) and the cancel in
// packages/omo-computer-sdk/src/session.ts.
//
// `changed` is the truth: something the handle was given for is no longer so. The four flags beside it are what the
// engine can read when the handle is used. `delivered` says the caller got the handle, so it may keep it. `owed` says
// that a delivered call reserved the window and its grace still runs: a later call that fails must not end that.

/** 0 no call, 1 name resolved, 2 window reserved, 3 observed: the reply is on its way. */
type Step = 0 | 1 | 2 | 3
/** 0 none, 1 given out, 2 refused once and therefore refused for good. */
type Handle = 0 | 1 | 2

let step: Step = 0
let calls: 0 | 1 | 2 | 3 = 0
let approved = false
let missing = false
let reusing = false
let cancelled = false

let handle: Handle = 0
let delivered = false
let reserved = false
let before = false
let owed = false

let changed = false
let replaced = false
let closed = false
let revoked = false
let expired = false

let inputOnInvalidHandle = false
let openedUnapproved = false

function begin(): void {
  if (calls === 0) calls = 1
  else if (calls === 1) calls = 2
  else calls = 3
  step = 1
  approved = false
  missing = false
  reusing = false
  cancelled = false
}

function finish(): void {
  step = 0
  cancelled = false
}

function usable(): boolean {
  return handle === 1 && !replaced && !closed && !revoked && !expired
}

export function resolveWindow(): void {
  if (step !== 0 || calls === 3 || usable()) return
  begin()
}

export function resolveClosedApp(): void {
  if (step !== 0 || calls === 3 || usable()) return
  begin()
  missing = true
}

/** Two windows fit equally: the candidates are the answer. */
export function resolveAmbiguous(): void {
  if (step !== 0 || calls === 3 || usable()) return
  begin()
  finish()
}

/** The same app again in the same turn keeps its handle and reads the window again. */
export function reuseHandle(): void {
  if (step !== 0 || calls === 3 || !usable()) return
  begin()
  approved = true
  reusing = true
}

export function approve(): void {
  if (step !== 1 || approved) return
  approved = true
}

export function deny(): void {
  if (step !== 1 || approved) return
  finish()
}

export function openApp(): void {
  if (step !== 1 || !missing || !approved) return
  if (!approved) openedUnapproved = true
  missing = false
}

export function reserve(): void {
  if (step !== 1 || missing || !approved) return
  before = reserved
  reserved = true
  step = 2
}

export function observe(): void {
  if (step !== 2) return
  step = 3
  if (reusing) return
  handle = 1
  delivered = false
  changed = false
  replaced = false
  closed = false
  revoked = false
  expired = false
}

export function observeFails(): void {
  if (step !== 2) return
  reserved = before
  finish()
}

export function cancel(): void {
  if (step === 0 || cancelled) return
  cancelled = true
}

export function deliver(): void {
  if (step !== 3 || cancelled) return
  delivered = true
  owed = true
  finish()
}

/** The reply of a cancelled call never reaches the caller. What the call took is given back. */
export function releaseCancelled(): void {
  if (step !== 3 || !cancelled) return
  reserved = before
  if (!reusing) handle = 0
  finish()
}

/** An engine that does not answer a cancel in time is killed: a dead holder reserves nothing. */
export function killEngine(): void {
  if (step === 0 || !cancelled) return
  reserved = false
  owed = false
  handle = 0
  delivered = false
  finish()
}

/** The report's grace ended, or the session closed. */
export function reservationEnds(): void {
  if (step !== 0 || !reserved) return
  reserved = false
  owed = false
}

export function appReplaced(): void {
  if (step !== 0 || handle === 0) return
  replaced = true
  changed = true
}

export function windowClosed(): void {
  if (step !== 0 || handle === 0) return
  closed = true
  changed = true
}

export function permissionChanged(): void {
  if (step !== 0 || handle === 0) return
  revoked = true
  changed = true
}

export function turnEnded(): void {
  if (step !== 0 || handle === 0) return
  expired = true
  changed = true
}

/** After a refusal the system may hand the same window ID out again. */
export function windowReturns(): void {
  if (step !== 0 || handle !== 2) return
  replaced = false
  closed = false
}

export function sendInput(): void {
  if (step !== 0 || handle === 0) return
  if (handle === 2) return
  if (replaced || closed || revoked || expired) {
    handle = 2
    return
  }
  if (changed) inputOnInvalidHandle = true
}

export function noInputIsAcceptedOnAnInvalidHandle(): boolean {
  return !inputOnInvalidHandle
}

/** Holds for a cancelled, a denied and an ambiguous call alike. */
export function onlyADeliveredCallKeepsAReservation(): boolean {
  return step !== 0 || !reserved || owed
}

export function anUndeliveredCallEndsNoEarlierReservation(): boolean {
  return step !== 0 || reserved || !owed
}

export function onlyADeliveredCallKeepsAHandle(): boolean {
  return step !== 0 || handle === 0 || delivered
}

export function nothingOpensBeforeItIsApproved(): boolean {
  return !openedUnapproved
}
