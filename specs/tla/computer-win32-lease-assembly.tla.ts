// One leased call over the assembled Windows backend. Arming hands the session's tag to the
// lease before the lease sends anything; the presence surface can go away at any time; whatever
// is still pressed goes up when the lease ends, also when nothing else has to be restored.
type End = "none" | "done" | "escape" | "lost"

let held = false
let leases = 0
let armedTag = 0
let leaseTag = 0
let sentTag = 0
let up = false
let pressed = false
let escaped = false
let calling = false
let interrupted = false
let end: End = "none"
let tookBack = false
let sentUnseen = false

// Every session opens with a tag of its own.
export function startCall(tag: 1 | 2) {
  if (calling || held || leases === 2) return
  calling = true
  interrupted = false
  armedTag = tag
}

export function acquire() {
  if (!calling || held || leases === 2) return
  if (interrupted) return
  tookBack = end === "escape" || end === "lost"
  leaseTag = armedTag
  held = true
  leases += 1
  up = true
  escaped = false
  sentTag = 0
  sentUnseen = false
  end = "none"
}

export function press() {
  if (!held || !calling || pressed) return
  // Asked between two units; the first loss seen ends the lease before the next press.
  if (escaped || !up) return
  sentTag = leaseTag
  sentUnseen = !up
  pressed = true
}

export function release() {
  if (!held || !calling || escaped || !up) return
  pressed = false
}

export function surfaceGoes() {
  if (!held) return
  up = false
}

export function userPressesEscape() {
  if (!held) return
  escaped = true
}

/** @fair */
export function poll() {
  if (!held || (!escaped && up)) return
  interrupted = true
  finish(escaped ? "escape" : "lost")
}

export function finishCall() {
  if (!calling) return
  if (held) finish(escaped ? "escape" : "done")
  calling = false
  end = "none"
}

function finish(why: End) {
  pressed = false
  held = false
  up = false
  end = why
}

export const theGuardKnowsTheLeasesInput = () => !held || sentTag === 0 || sentTag === armedTag

export const nothingStaysPressed = () => held || !pressed

export const nothingIsSentUnseen = () => !sentUnseen

export const anEscapeIsNeverReportedAsALoss = () => !(escaped && end === "lost")

export const aCallNeverTakesTheLeaseBack = () => !tookBack

const _ended = () => !held

/** @leadsTo _ended */
export const aLostSurfaceEndsTheLease = () => held && !up
