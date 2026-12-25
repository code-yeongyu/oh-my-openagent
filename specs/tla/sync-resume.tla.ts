// #17943. One memory repository in one OmO process. Up to two sessions hold it, and one sync engine serves them. The
// switch is turned off and on by another process, which tells this one nothing. A start reads the switch and then opens
// the engine or leaves the repository idle; an engine that notices the switch is off closes, and closing takes time.
// A session that opens starts an idle repository again. Left out: starts that fail or hang and their retries, the
// bound on waiting for a close, and a switch turned on between an engine's look at it and its close.
type Entry = "absent" | "starting" | "opening" | "sawOff" | "idle" | "running"

let on = true
let turnedOff = 0
let entry: Entry = "absent"
let sessions = 0
let arriving = 0
let closing = false
let lookAgain = false
let openedWhileOn = false

function enter() {
  sessions += 1
  if (on) openedWhileOn = true
  if (entry === "absent") entry = "starting"
  else if (entry === "idle") entry = "starting"
  else if (entry !== "running") lookAgain = true
}

export function openSession() {
  if (sessions + arriving === 2) return
  if (closing) arriving += 1
  else enter()
}

export function arriveAfterClose() {
  if (arriving === 0 || closing) return
  arriving -= 1
  enter()
}

export function readSwitch() {
  if (entry !== "starting") return
  entry = on ? "opening" : "sawOff"
}

// A session that came in while the start was under way waits for its answer and tries again when it is "off".
export function settle() {
  if (entry !== "sawOff") return
  entry = lookAgain ? "starting" : "idle"
  lookAgain = false
}

export function openEngine() {
  if (entry !== "opening") return
  entry = "running"
  lookAgain = false
}

export function noticeOff() {
  if (entry !== "running" || on) return
  entry = "idle"
  closing = true
}

export function finishClose() {
  if (!closing) return
  closing = false
}

export function turnOff() {
  if (!on || turnedOff === 2) return
  on = false
  turnedOff += 1
  openedWhileOn = false
}

export function turnOn() {
  if (on) return
  on = true
}

// Sync was turned on in this process, which starts its idle repositories at once.
export function resumeHere() {
  if (entry !== "idle" || !on || closing) return
  entry = "starting"
}

// The last session takes the repository with it; a start or an engine under way ends inside the close.
export function closeSession() {
  if (sessions === 0) return
  sessions -= 1
  if (sessions > 0) return
  if (entry !== "idle") closing = true
  entry = "absent"
  lookAgain = false
  openedWhileOn = false
}

export const oneEngineAtATime = () => !(closing && (entry === "opening" || entry === "running"))
export const heldExactlyBySessions = () => (sessions === 0) === (entry === "absent")
export const openedSessionSyncs = () => !(on && openedWhileOn && entry === "idle")
