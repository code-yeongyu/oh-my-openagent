// The macOS stop chord. A listening tap hears it for as long as the stop path is armed. A lease's
// guard sits in front of that tap and withholds the key, so it hears the chord as well, and both write
// one latch. The session reads the latch before every input, the first of a call and each one after it. macOS may turn the listening tap off or
// hide the keys (secure input), and its thread may die; the listener then reads deaf and tries again
// only after a wait. The stop path may be started again at any time, also for another chord.
type Slot = "unarmed" | "hearing" | "deaf"
// A lost tap is gone once the listener noticed it.
type Tap = "on" | "lost" | "gone"

let slot: Slot = "unarmed"
let tap: Tap = "gone"
let secure = false
let leased = false
let calling = false
// The wait after the loss was noticed has passed.
let due = false
// The latch: a press nobody has read.
let pressed = false
let stopped = false

let owed = false
let presses = 0
let userStopped = false
let lossUntold = false
let admittedDeaf = false
let keptOutsideALease = false

export function start() {
  // The session serves one request at a time.
  if (calling) return
  // The replaced listener takes its tap along, and never the latch.
  tap = secure ? "gone" : "on"
  due = false
  lossUntold = false
  read()
}

export function userPressesTheChord() {
  if (slot === "unarmed" || presses === 2 || secure) return
  presses += 1
  const isWithheld = leased
  if (isWithheld && !leased) keptOutsideALease = true
  // A key the guard withholds never gets to the listening tap.
  if (!isWithheld && tap !== "on") return
  owed = true
  pressed = true
}

export function engineSendsTheChord() {
  if (slot === "unarmed" || secure) return
  const isOwn = true
  if (isOwn || (!leased && tap !== "on")) return
  pressed = true
}

export function tapIsLost() {
  if (tap !== "on") return
  tap = "lost"
  lossUntold = true
}

export function secureInputTurns() {
  secure = !secure
}

export function timePasses() {
  if (tap === "gone") due = true
}

function read() {
  if (pressed) {
    pressed = false
    owed = false
    stopped = true
    userStopped = true
    slot = "hearing"
    return
  }
  if (tap === "lost") {
    tap = "gone"
    due = false
  }
  if (tap === "gone" && due && !secure) tap = "on"
  const hears = tap === "on" && !secure
  slot = hears ? "hearing" : "deaf"
  if (!hears) lossUntold = false
}

// The first input of a call: the listener is read, then the gate decides.
export function send() {
  if (slot === "unarmed" || calling) return
  read()
  if (stopped || slot !== "hearing") return
  calling = true
  inputGoesOut()
}

// Every further input of that call. The listener is read again, and the same rule decides.
export function sendNext() {
  if (!calling) return
  read()
  const goesOn = !stopped && slot === "hearing"
  if (goesOn) inputGoesOut()
  else calling = false
}

export function callReturns() {
  calling = false
}

function inputGoesOut() {
  if (secure || tap !== "on" || lossUntold) admittedDeaf = true
}

export function takeLease() {
  if (slot === "unarmed" || leased) return
  read()
  if (stopped || slot !== "hearing") return
  leased = true
}

export function leaseEnds() {
  leased = false
}

export function userResumes() {
  if (!stopped || pressed) return
  stopped = false
  userStopped = false
}

export const aPressWhileArmedIsNeverLost = () => !owed || pressed || stopped

export const noInputWhileDeaf = () => !admittedDeaf

export const onlyTheUserStops = () => !(pressed || stopped) || owed || userStopped

export const theUserKeepsTheKeyOutsideALease = () => !keptOutsideALease
