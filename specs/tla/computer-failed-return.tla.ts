// What becomes of a return that failed: the lease ended, the desktop is still where the lease put it, and somebody has to
// hear of it once, however many leases and sessions come before the next answer.
// Models crates/omo-computer-session/src/grant/origin.rs (finish_lease), release.rs (Restoration::after, restoration_of,
// desktop_returned) and host.rs (close_control), with the reports of mutate/funnel/{mod,delivered}.rs and the exit code of
// crates/omo-computer-engine/src/stdio.rs.
//
// How one lease ends is in computer-lease-end.tla.ts. An answer in the legacy report mode has no field for the return
// and is left out: the SDK opens every session in object mode.

type Part = "nothing" | "restored" | "failed"

/** `Control::restoration`. */
let focus: Part = "nothing"
let space: Part = "nothing"
let isHeld = false
let hasExited = false

// What nobody has heard of yet, whatever the engine kept.
let isFocusOwed = false
let isSpaceOwed = false
let wasMissed = false
let wasRepeated = false

const hasFailed = () => focus === "failed" || space === "failed"

function forget(): void {
  focus = "nothing"
  space = "nothing"
}

function tell(): void {
  if ((isFocusOwed && focus !== "failed") || (isSpaceOwed && space !== "failed")) wasMissed = true
  if ((!isFocusOwed && focus === "failed") || (!isSpaceOwed && space === "failed")) wasRepeated = true
  isFocusOwed = false
  isSpaceOwed = false
}

export function takeLease(): void {
  if (hasExited || isHeld) return
  isHeld = true
}

/** For any reason, asked for or not. */
export function endLease(focusNow: Part, spaceNow: Part): void {
  if (!isHeld) return
  isHeld = false
  if (focus !== "failed") focus = focusNow
  if (space !== "failed") space = spaceNow
  if (focusNow === "failed") isFocusOwed = true
  if (spaceNow === "failed") isSpaceOwed = true
}

/** The report of a call that was sent, or the refusal of one that was cancelled. */
export function answer(): void {
  if (hasExited) return
  tell()
  forget()
}

/** A cell may catch the error, so what came back is said again by the next answer, and a failure is not. */
export function refuse(): void {
  if (hasExited) return
  tell()
  if (hasFailed()) forget()
}

/** `control.revoke` ended the lease before it asks. */
export function revoke(): void {
  if (hasExited || isHeld) return
  tell()
  if (hasFailed()) forget()
}

/** `session.close`, or an open over an open session. Neither has a word for the desktop. */
export function closeSession(): void {
  if (hasExited || isHeld) return
  if (!hasFailed()) forget()
}

export function exit(): void {
  if (hasExited || isHeld) return
  tell()
  forget()
  hasExited = true
}

export const everyFailedReturnIsSaid = () => !wasMissed

export const noFailedReturnIsSaidTwice = () => !wasRepeated
