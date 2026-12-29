// How the engine ends a foreground lease, one step of the product code at a time.
// Models crates/omo-computer-session/src/grant/origin.rs (finish_lease, Lease::restore), input_guard.rs (observe_guard,
// last_word) and release.rs (close_approval), over crates/omo-computer-backend-macos/src/foreground/restore.rs, and the
// send loop of src/intervention/send.rs with its looks between two units (look.rs).
//
// The session runs on one thread, so ends and requests never overlap: a request that comes during an end waits. What
// other threads and processes do falls between any two steps: the guard hears the user, the listener latches the stop,
// the reader takes a cancel, the helper loses the border, and the user or an application changes what is in front.
//
// The host, a hung or killed engine and the helper's own life are in computer-cancel-restore.tla.ts.
// One send per run models a press and release after an initial move, on either route.
// Left out: a hold policy, which only drops input (computer-lease-input-guard), and a lost guard, which ends the lease
// like a lost border. Looking who is in front and activating another application count as one step; macOS offers no
// call that does both.

type End = "release" | "displayRelease" | "idle" | "stop" | "cancelled" | "presenceLost" | "takeover" | "escape"

let phase:
  | "free"
  | "held"
  | "taken"
  | "read"
  | "spaceBack"
  | "frontBack"
  | "returned"
  | "disarmed"
  | "decided"
  | "closed"
  | "hidden"
  | "freed" = "free"
// One lease suffices to check the approval left after it ends.
let hadLease = false,
  slot = false,
  armed = false,
  isKeyDown = false
let border: "none" | "up" | "lost" = "none"

// What the user sees. `home` is what the lease found.
let front: "home" | "lease" | "user" = "home"
let space: "home" | "lease" | "sliding" = "home"
let observed: "home" | "lease" | "user" = "home"
/** What the lease says it gave back. */
let back: "open" | "nothing" | "restored" | "failed" | "userMovedOn" = "open"

// Why it ends: what the guard has not been asked for yet, what a poll read, what was asked, the answer of `disarm`.
let signal: "none" | "human" | "escape" = "none"
let seen: "none" | "cancelled" | "presenceLost" | "takeover" | "escape" = "none"
let asked: End = "release"
let heard: "none" | "human" | "escape" = "none"
let why: End = "release"

let granted = false,
  suspended = false,
  hasAsked = false
let calling = false,
  cancelled = false,
  stopped = false
let heldInCall = false,
  hasEndedLease = false

// A stroke owes its release until the up event or cleanup.
let send: "unsent" | "looking" | "asking" | "posting" | "stopping" | "done" = "unsent"
let isForeground = false,
  isOwed = false
let interrupted = false

// What happened, for the properties.
let escaped = false,
  releases = 0,
  isParkOwed = false
let leaked = false,
  overrode = false,
  claimedWrongly = false
let tookUnapproved = false,
  keptAfterCancel = false
let pressedLate = false,
  droppedLate = false,
  sentAfterTheEnd = false

const isClosed = () => phase === "closed" || phase === "hidden" || phase === "freed"
/** The loop takes the next request. One that came during an end or a call waited, and changed nothing by it. */
const isServing = () => phase === "free" || phase === "held"
const isSending = () => send !== "unsent" && send !== "done"

export function approve(): void {
  if (!isServing() || calling || stopped || hasAsked) return
  hasAsked = true
  granted = true
}

export function startCall(): void {
  if (!isServing() || calling) return
  calling = true
  heldInCall = phase === "held"
}

export function takeLease(): void {
  if (phase !== "free" || !calling || cancelled || stopped || hadLease || isSending()) return
  if (!granted || suspended) return
  if (!granted || suspended || stopped) tookUnapproved = true
  hadLease = true
  slot = true
  armed = true
  border = "up"
  heldInCall = true
  phase = "held"
}

export function enterWindow(): void {
  if (phase !== "held" || isSending() || !calling || front !== "home" || seen !== "none") return
  front = "lease"
  space = "lease"
}

/** A key the caller holds on purpose. It stays down until the return lets go. */
export function press(): void {
  if (phase !== "held" || isSending() || !calling || front !== "lease" || signal !== "none" || seen !== "none") return
  isKeyDown = true
}

/** `call_over`: it polls once more, so an end that is due comes first. */
export function callReturns(): void {
  if (!isServing() || !calling || isSending()) return
  if (phase === "held" && (isKeyDown || seen !== "none" || signal !== "none" || cancelled || border === "lost")) return
  if (cancelled && hasEndedLease) granted = false
  if (cancelled && heldInCall && granted) keptAfterCancel = true
  hasEndedLease = false
  heldInCall = false
  calling = false
  cancelled = false
}

// The send loop.

export function startSend(inForeground: boolean): void {
  if (!isServing() || !calling || send !== "unsent" || cancelled || stopped) return
  if (inForeground && (phase !== "held" || front !== "lease" || seen !== "none")) return
  isForeground = inForeground
  send = "looking"
}

const isNoted = () => stopped || cancelled || seen === "escape" || interrupted || (isForeground && seen !== "none")

// Ending the lease here could leave the release for the restored desktop.
export function look(): void {
  if (send !== "looking" || !isServing()) return
  note()
  if (isNoted()) send = "stopping"
  else if (isForeground) send = "posting"
  else send = "asking"
}

// A background send can return an earlier lease. Resume here after tellHook.
export function lookAgain(): void {
  if (send !== "asking" || !isServing()) return
  note()
  if (phase === "held" && seen !== "none") return take(seen)
  send = cancelled || interrupted ? "stopping" : "posting"
}

/** The next unit: down, or up again. */
export function post(): void {
  if (send !== "posting" || !isServing()) return
  if (!isForeground && interrupted) sentAfterTheEnd = true
  if (!isOwed && isForeground && phase !== "held") pressedLate = true
  if (isOwed) finishSend()
  else {
    isOwed = true
    send = "looking"
  }
}

// Cleanup and a normal up both release on the stroke's route.
export function stopSend(): void {
  if (send === "stopping" && isServing()) finishSend()
}

function finishSend(): void {
  if (isOwed && isForeground && phase !== "held") droppedLate = true
  isOwed = false
  isForeground = false
  interrupted = false
  send = "done"
}

// The world, between any two steps.

export function userTypes(key: "human" | "escape"): void {
  if (phase === "free") return
  if (!armed) {
    // It reaches the application in front.
    if (front === "lease" && back !== "failed") leaked = true
    return
  }
  if (key === "escape") escaped = true
  if (signal !== "escape") signal = key
}

export function frontChanges(): void {
  if (phase !== "free") front = "user"
}
export function spaceArrives(): void {
  if (space === "sliding") space = "home"
}
export function borderIsLost(): void {
  if (border === "up") border = "lost"
}
export function stopKey(): void {
  stopped = true
}
export function cancel(): void {
  if (calling) cancelled = true
}

// Only the send loop polls during a stroke.
export function observe(): void {
  if (!isSending()) note()
}

function note(): void {
  if (!canObserve()) return
  if (seen !== "escape" && signal !== "none") {
    seen = signal === "escape" ? "escape" : "takeover"
    signal = "none"
  } else seen = border === "lost" ? "presenceLost" : "cancelled"
}

function canObserve(): boolean {
  if (phase !== "held") return false
  if (seen !== "escape" && signal !== "none") return true
  return seen === "none" && (border === "lost" || cancelled)
}

function take(end: End): void {
  asked = end
  phase = "taken"
}

/** `poll_guard`. */
export function endForWhatWasSeen(): void {
  if (phase !== "held" || seen === "none" || isSending()) return
  take(seen)
}

export function endForTheStop(): void {
  if (phase !== "held" || !stopped || isSending()) return
  granted = false
  take("stop")
}

export function endForIdleness(): void {
  if (phase === "held" && !isSending()) take("idle")
}

/** `control.release` and `display.release`. Without a lease only the hook hears of the second one. */
export function serveRequest(request: "release" | "displayRelease"): void {
  if (phase !== "held" || calling) return
  if (request === "displayRelease") isParkOwed = true
  take(request)
}

// `finish_lease`, in its order.

/** Lets go of what is still down, then looks at the desktop. */
export function readDesktop(): void {
  if (phase !== "taken") return
  isKeyDown = false
  observed = front
  phase = "read"
}

/** Each write is for a desktop that is still as it was read. */
export function giveSpaceBack(): void {
  if (phase !== "read") return
  if (observed === "lease" && front === observed) space = "sliding"
  phase = "spaceBack"
}

/** The activation may be refused. */
export function giveFrontBack(works: boolean): void {
  if (phase !== "spaceBack") return
  if (observed === "lease" && front === observed && works) bringHome()
  phase = "frontBack"
}

function bringHome(): void {
  if (front === "user") overrode = true
  front = "home"
}

/** Reads the desktop back. A Space that still slides counts as not returned. */
export function proveReturn(): void {
  if (phase !== "frontBack") return
  if (observed === "lease") back = front === "home" && space === "home" ? "restored" : "failed"
  else back = observed === "user" ? "userMovedOn" : "nothing"
  if (back === "restored" && (front !== "home" || space !== "home")) claimedWrongly = true
  phase = "returned"
}

/** The guard stops judging and answers what no poll has read. */
export function disarm(): void {
  if (phase !== "returned") return
  armed = false
  heard = signal
  signal = "none"
  phase = "disarmed"
}

/** `last_word`. */
export function decideWhy(): void {
  if (phase !== "disarmed") return
  why = asked
  if (asked !== "stop") {
    if (seen === "escape" || heard === "escape") why = "escape"
    else if (seen === "takeover" || heard === "human") why = "takeover"
  }
  if (isSending()) interrupted = why === "escape" || why === "cancelled"
  seen = "none"
  heard = "none"
  phase = "decided"
}

export function closeApproval(): void {
  if (phase !== "decided") return
  if (why === "escape" || why === "takeover") suspended = true
  if (why === "cancelled") granted = false
  // One that ends between two calls is forgotten before the next.
  hasEndedLease = calling
  phase = "closed"
}

export function endPresence(): void {
  if (phase !== "closed") return
  border = "none"
  phase = "hidden"
}

export function releaseSlot(): void {
  if (phase !== "hidden") return
  slot = false
  releases += 1
  phase = "freed"
}

export function tellHook(): void {
  if (phase !== "freed") return
  const cause = asked === "displayRelease" ? asked : why
  if (cause === "displayRelease") isParkOwed = false
  phase = "free"
  // Merge equivalent states once the last observer has read the result.
  asked = "release"
  why = "release"
  observed = "home"
  front = "home"
  space = "home"
  back = "open"
  releases = 0
}

export const anEscapeSuspendsTheApproval = () => !escaped || !(isClosed() || phase === "free") || !granted || suspended

export const anEscapeIsTheReason = () =>
  !escaped || !(phase === "decided" || isClosed()) || why === "escape" || why === "stop"

export const theDisplayReleaseReachesTheHook = () => phase !== "free" || !isParkOwed

export const theSlotIsReleasedOnce = () => releases === (phase === "freed" ? 1 : 0)

export const theSlotGoesLast = () =>
  slot || phase === "free" || (!armed && border === "none" && !isKeyDown && back !== "open")

export const noInputReachesTheLeasesWindow = () => !leaked

export const theApprovalClosesAfterTheReturn = () => phase !== "closed" || (back !== "open" && !armed)

export const neverOverTheUsersSwitch = () => !overrode

export const aReturnIsClaimedOnlyWhenItHappened = () => !claimedWrongly

export const aDesktopLeftBehindIsSaid = () => back === "open" || front !== "lease" || back === "failed"

export const noLeaseWithoutALiveApproval = () => !tookUnapproved

/** Also when the lease ended for another reason, before the cancel or during it. */
export const aCancelUnderALeaseSpendsTheApproval = () => !keptAfterCancel

export const noPressAfterTheGiveBack = () => !pressedLate

export const noReleaseIsDroppedOnTheRestoredDesktop = () => !droppedLate

// A background send must honor Escape and cancel even after returning an earlier lease.
export const noUnitAfterAnEndThatStopsIt = () => !sentAfterTheEnd

const isEndDue = () => signal !== "none" || border === "lost" || cancelled

/** The other phases always have their one next step. */
export const anEndThatIsDueIsActedOn = () => phase !== "held" || !isEndDue() || canObserve() || seen !== "none"
