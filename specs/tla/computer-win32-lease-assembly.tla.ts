// One leased call over the assembled Windows backend: a click, which is a press and a release with a
// check before each, an Escape and a presence surface that may come between any two steps, and the end
// of the lease in the steps the session takes it down in.
//
// crates/omo-computer-backend-win32/src/backend/lease.rs owns the tag and forwards the release;
// crates/omo-computer-session/src/grant/input_guard.rs and origin.rs own the order. `lastWord` is what
// the end of a lease needs from both: the guard has it ready after `disarm`, and the session has to
// ask for it.
type End = "none" | "done" | "escape" | "lost"
type Lease = "none" | "arming" | "held" | "releasing" | "restoring" | "disarming" | "ending"
type Check = "none" | "input" | "passed"

let lease: Lease = "none"
let leases = 0
let armedTag = 0
let leaseTag = 0
let sentTag = 0

// Facts: the surface is on the screen, the user pressed Escape, the button is down.
let up = false
let escaped = false
let pressed = false

// What the session knows: how far the check before the next unit got, and why the lease ends.
let check: Check = "none"
let sawEscape = false
let asked: End = "none"
let end: End = "none"

let calling = false
let interrupted = false
let tookBack = false
let sentAfterSeen = false
let sentUnseen = 0

// Every session opens with a tag of its own.
export function startCall(tag: 1 | 2) {
  if (calling || lease !== "none" || leases === 2) return
  calling = true
  interrupted = false
  armedTag = tag
}

// lease.rs, `LeaseGuard::arm`: the tag first, then the hooks. From here an Escape is withheld.
export function arm() {
  if (!calling || lease !== "none" || leases === 2 || interrupted) return
  tookBack = end === "escape" || end === "lost"
  lease = "arming"
  leases += 1
  escaped = false
  check = "none"
  sawEscape = false
  sentTag = 0
  sentUnseen = 0
  asked = "none"
  end = "none"
}

// origin.rs, `begin_lease`: `foreground` hands the lease its tag (lease.rs, `tagged`), then the surface
// is shown.
export function begin() {
  if (lease !== "arming") return
  leaseTag = armedTag
  up = true
  lease = "held"
}

// input_guard.rs, `observe_guard`: the guard's signals first.
/** @fair */
export function checkTheInput() {
  if (lease !== "held" || check !== "none") return
  sawEscape = escaped
  check = "input"
}

// input_guard.rs, `observe_guard`, then the surface; `poll_guard` ends the lease for either.
/** @fair */
export function checkTheSurface() {
  if (lease !== "held" || check !== "input") return
  if (sawEscape || !up) {
    asked = sawEscape ? "escape" : "lost"
    interrupted = true
    check = "none"
    lease = "releasing"
    return
  }
  check = "passed"
}

function send() {
  sentTag = leaseTag
  if (interrupted) sentAfterSeen = true
  if (!up && sentUnseen < 2) sentUnseen += 1
  check = "none"
}

export function pressTheButton() {
  if (lease !== "held" || check !== "passed" || !calling || pressed) return
  pressed = true
  send()
}

export function releaseTheButton() {
  if (lease !== "held" || check !== "passed" || !calling || !pressed) return
  pressed = false
  send()
}

/** A wait ends and the session looks again before it sends. @fair */
export function waitIsOver() {
  if (lease !== "held" || check !== "passed") return
  check = "none"
}

export function finishCall() {
  if (!calling || lease !== "held" || check !== "none") return
  asked = "done"
  lease = "releasing"
}

/** The call is over without a lease, or after its lease. */
export function callReturns() {
  if (!calling || lease !== "none") return
  calling = false
  escaped = false
  end = "none"
}

export function surfaceGoes() {
  if (lease === "none" || lease === "arming") return
  up = false
}

// The hooks are in until `disarm`.
export function userPressesEscape() {
  if (lease === "none" || lease === "ending") return
  escaped = true
}

/** origin.rs, `Lease::restore`, `release_held`; lease.rs hands it on. @fair */
export function letGoOfTheButton() {
  if (lease !== "releasing") return
  pressed = false
  lease = "restoring"
}

/** origin.rs, `Lease::restore`, the rest of it. @fair */
export function restore() {
  if (lease !== "restoring") return
  lease = "disarming"
}

/** origin.rs, `finish_lease`, `disarm_guard`. @fair */
export function disarm() {
  if (lease !== "disarming") return
  lease = "ending"
}

/** origin.rs, `finish_lease`, with what the hooks withheld up to their end. @fair */
export function lastWord() {
  if (lease !== "ending") return
  end = escaped ? "escape" : asked
  if (end !== "done") interrupted = true
  up = false
  lease = "none"
}

export const theGuardKnowsTheLeasesInput = () => lease === "none" || sentTag === 0 || sentTag === armedTag

export const nothingStaysPressed = () => lease !== "none" || !pressed

// The surface can go between the check and the unit it let through: that one unit goes out.
export const nothingIsSentAfterTheLossIsSeen = () => !sentAfterSeen

export const onlyOneUnitIsSentUnseen = () => sentUnseen < 2

export const anEscapeIsNeverReportedAsALoss = () => !(escaped && lease === "none" && end === "lost")

export const escapeIsRecorded = () => lease !== "none" || !escaped || end === "escape"

export const aCallNeverTakesTheLeaseBack = () => !tookBack

const _ended = () => lease === "none"

/** @leadsTo _ended */
export const aLostSurfaceEndsTheLease = () => lease === "held" && !up

/** @leadsTo _ended */
export const anEscapeEndsTheLease = () => lease === "held" && escaped
