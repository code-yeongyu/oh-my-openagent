// How a foreground lease ends, from the host to the desktop. The host (packages/omo-computer-sdk engine.ts and
// desktop-hold.ts, omo-senpi desktop-users.ts) sends calls, cancels them, asks for the desktop at the end of the work
// and kills an engine that does not answer. The engine (crates/omo-computer-session grant/release.rs and origin.rs,
// omo-computer-engine stdio.rs) takes the lease under a live approval and gives the desktop back at its next wait.
//
// Ends come together in any order: the work is done, the lease timed out, a cancel, the user's input, the run or the
// kernel is over. Taking the lease and one unit of input are one step each, as the engine never stops inside them.

let engine: "running" | "hung" | "killed" = "running"
let calling = false
let approvals = 0
let approved = false
/** The user ended the approved work, or it is over. Only a new approval opens it again. */
let closed = false
let leases = 0
let held = false
// What is in front of the user while and after a lease: their own desktop, the lease's, or what they switched to.
let front: "home" | "lease" | "user" = "home"
let isDown = false
// The ends the engine has not acted on.
let cancelled = false
let userEnded = false
let timedOut = false
let released = false
// The run or the kernel that made the calls is over.
let over = false
// How the last lease went.
let restores = 0
let told = false
let overrode = false
let tookUnapproved = false
let servedStale = false

/** Only the user approves. */
export function approve(): void {
  if (approvals === 2 || approved || engine !== "running") return
  approvals += 1
  approved = true
  closed = false
}

export function sendCall(): void {
  if (over || calling || engine === "killed" || released) return
  if (over) servedStale = true
  calling = true
}

export function takeLease(): void {
  if (!calling || held || engine !== "running" || leases === 2) return
  if (cancelled || userEnded) return
  if (!approved) return
  if (closed || !approved) tookUnapproved = true
  held = true
  leases += 1
  front = "lease"
  restores = 0
  told = false
}

export function press(): void {
  if (!calling || !held || engine !== "running" || cancelled || userEnded) return
  isDown = !isDown
}

export function callReturns(): void {
  if (!calling || engine !== "running" || cancelled || userEnded || isDown) return
  calling = false
}

export function userSwitches(): void {
  if (!held || front === "user") return
  front = "user"
}

/** Escape or any other input of the user. */
export function userSteps(): void {
  if (!held || userEnded) return
  userEnded = true
}

export function leaseTimesOut(): void {
  if (!held || calling || timedOut) return
  timedOut = true
}

export function cancel(): void {
  if (!calling || cancelled) return
  cancelled = true
}

/** The run ends, or its kernel exits: the call that runs is cancelled, and the desktop is asked for. */
export function workIsOver(): void {
  if (over) return
  over = true
  if (calling) cancelled = true
  released = true
}

export function engineHangs(): void {
  if (engine !== "running" || !calling) return
  engine = "hung"
}

function giveBack(): void {
  if (front === "user") overrode = true
  front = "home"
}

function isDue(): boolean {
  return cancelled || userEnded || timedOut || (released && !calling)
}

/** The next wait of the call, or the engine's own poll between calls. Every end goes through here. */
/** @fair */
export function engineEnds(): void {
  if (engine !== "running" || !isDue()) return
  if (held) {
    if (front === "lease") giveBack()
    restores += 1
    held = false
  }
  isDown = false
  if (cancelled || userEnded || released) closed = true
  if (cancelled || userEnded || released) approved = false
  calling = false
  cancelled = false
  userEnded = false
  timedOut = false
  released = false
}

/** Its bound is over and the engine has not answered. */
/** @fair */
export function kill(): void {
  if (engine !== "hung" || (!cancelled && !released)) return
  engine = "killed"
  if (held) told = true
  held = false
  calling = false
  cancelled = false
  userEnded = false
  timedOut = false
  released = false
  approved = false
  closed = true
}

export const everyLeaseIsRestoredOnceOrReported = () =>
  held || leases === 0 || (restores === 1 && !told) || (restores === 0 && told)

export const neverOverTheUsersSwitch = () => !overrode

export const noLeaseWithoutALiveApproval = () => !tookUnapproved && (!held || approved)

export const noKeyStaysDownInALivingEngine = () => engine === "killed" || held || !isDown

export const noRequestOfEndedWorkIsServed = () => !servedStale

export const theDesktopIsNotLeftInSilence = () => held || front !== "lease" || told

const _back = () => !held

/** @leadsTo _back */
export const anEndIsActedOn = () => held && cancelled
