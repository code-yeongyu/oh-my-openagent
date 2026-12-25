// How the engine ends a foreground lease, one step of the product code at a time.
// Models crates/omo-computer-session/src/grant/origin.rs (finish_lease, Lease::restore), input_guard.rs (observe_guard,
// last_word) and release.rs (close_approval), over crates/omo-computer-backend-macos/src/foreground/restore.rs.
//
// The session runs on one thread, so ends and requests never overlap: a request that comes during an end waits. What
// other threads and processes do falls between any two steps: the guard hears the user, the listener latches the stop,
// the reader takes a cancel, the helper loses the border, and the user or an application changes what is in front.
//
// The host, a hung or killed engine and the helper's own life are in computer-cancel-restore.tla.ts.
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
/** One lease a run: what its end leaves of the approval is judged after it. */
let hadLease = false

// The lease's own things.
let slot = false
let armed = false
let border: "none" | "up" | "lost" = "none"
let isKeyDown = false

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

let granted = false
let suspended = false
let hasAsked = false
let calling = false
let cancelled = false
let stopped = false
/** `has_ended_lease` of the approval. */
let hasEndedLease = false

// What happened, for the properties.
let escaped = false
let releases = 0
let isParkOwed = false
let leaked = false
let overrode = false
let claimedWrongly = false
let tookUnapproved = false
let heldInCall = false
let keptAfterCancel = false

const isClosed = () => phase === "closed" || phase === "hidden" || phase === "freed"
/** The loop takes the next request. One that came during an end or a call waited, and changed nothing by it. */
const isServing = () => phase === "free" || phase === "held"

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
  if (phase !== "free" || !calling || cancelled || stopped || hadLease) return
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
  if (phase !== "held" || !calling || front !== "home" || seen !== "none") return
  front = "lease"
  space = "lease"
}

/** It stays down until the return lets go: the call that would release it is what the lease ends under. */
export function press(): void {
  if (phase !== "held" || !calling || front !== "lease" || signal !== "none" || seen !== "none") return
  isKeyDown = true
}

/** `call_over`: it polls once more, so an end that is due comes first. */
export function callReturns(): void {
  if (!isServing() || !calling) return
  if (phase === "held" && (isKeyDown || seen !== "none" || signal !== "none" || cancelled || border === "lost")) return
  if (cancelled && hasEndedLease) granted = false
  if (cancelled && heldInCall && granted) keptAfterCancel = true
  hasEndedLease = false
  heldInCall = false
  calling = false
  cancelled = false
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
  if (phase === "free" || front === "user") return
  front = "user"
}

export function spaceArrives(): void {
  if (space !== "sliding") return
  space = "home"
}

export function borderIsLost(): void {
  if (border !== "up") return
  border = "lost"
}

export function stopKey(): void {
  if (stopped) return
  stopped = true
}

export function cancel(): void {
  if (!calling || cancelled) return
  cancelled = true
}

// Why a lease ends.

/** `observe_guard`: the user's input, else a border that is gone, else the cancel. Escape is never replaced. */
export function observe(): void {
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

const canEnd = () => phase === "held" && seen !== "none"

function take(end: End): void {
  asked = end
  phase = "taken"
}

/** `poll_guard`. */
export function endForWhatWasSeen(): void {
  if (!canEnd() || seen === "none") return
  take(seen)
}

export function endForTheStop(): void {
  if (phase !== "held" || !stopped) return
  granted = false
  take("stop")
}

export function endForIdleness(): void {
  if (phase !== "held") return
  take("idle")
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
  forgetTheLease()
}

/** Nothing reads these before the next lease sets them. It keeps equal states equal. */
function forgetTheLease(): void {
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

const isEndDue = () => signal !== "none" || border === "lost" || cancelled

/** The other phases always have their one next step. */
export const anEndThatIsDueIsActedOn = () => phase !== "held" || !isEndDue() || canObserve() || canEnd()
