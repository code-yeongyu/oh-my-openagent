// One application asked for a window while the user works in another one. The window may come late or
// never, and the application may come to the front at any time although it was not asked to. The
// user may switch applications between any two reads. Three limits: a switch that ends before the
// next read is not seen, reading the front and acting on that read is one step, and the
// application the user started from does not end.
type Phase = "free" | "watching" | "returning" | "done"
type Front = "home" | "app" | "other"
type Outcome = "none" | "appeared" | "cameForward" | "noWindow"

let phase: Phase = "free"
let front: Front = "home"
let hasWindow = false
let windowReads = 0
let sawUserElsewhere = false
let outcome: Outcome = "none"
let activationDue = false

// What happened, for the invariants only: no step reads these.
let frontAtSuccess: Front = "home"
let givenBack = 0
let pulledUserAway = false

const isUnderWay = () => phase === "watching" || phase === "returning"

export function windowAppears() {
  if (phase !== "watching" || hasWindow) return
  hasWindow = true
}

export function applicationComesForward() {
  if (phase !== "watching" || front === "app") return
  if (front === "other" && !sawUserElsewhere) return
  front = "app"
}

export function userSwitches() {
  if (!isUnderWay() || front === "other") return
  front = "other"
}

export function userReturns() {
  if (!isUnderWay() || front !== "other" || !sawUserElsewhere) return
  front = "home"
}

/** @fair */
export function ask() {
  if (phase !== "free") return
  phase = "watching"
}

function cameForward() {
  outcome = "cameForward"
  if (sawUserElsewhere) {
    phase = "done"
    return
  }
  givenBack += 1
  activationDue = true
  phase = "returning"
}

/** @fair */
export function read() {
  if (phase !== "watching") return
  if (front === "app") {
    cameForward()
    return
  }
  sawUserElsewhere = front === "other"
  if (!hasWindow) return
  windowReads += 1
  if (windowReads < 2) return
  frontAtSuccess = front
  outcome = "appeared"
  phase = "done"
}

/** @fair */
export function deadline() {
  if (phase !== "watching" || hasWindow) return
  if (front === "app") {
    cameForward()
    return
  }
  outcome = "noWindow"
  phase = "done"
}

export function activationLands() {
  if (phase !== "returning" || !activationDue) return
  activationDue = false
  pulledUserAway = pulledUserAway || sawUserElsewhere
  if (front === "app") front = "home"
}

// The front is somebody else's by now, or the wait for it is over.
/** @fair */
export function returnEnds() {
  if (phase !== "returning") return
  phase = "done"
}

export const successLeavesTheApplicationBehind = () => outcome !== "appeared" || frontAtSuccess !== "app"
export const theFrontIsWatchedAfterTheWindow = () => outcome !== "appeared" || windowReads >= 2
export const successNeedsAWindow = () => outcome !== "appeared" || hasWindow
export const theFrontGoesBackAtMostOnce = () => givenBack <= 1
export const aUserWhoMovedOnIsLeftAlone = () => !pulledUserAway
/** @eventually */
export const everyCallEnds = () => phase === "done"
