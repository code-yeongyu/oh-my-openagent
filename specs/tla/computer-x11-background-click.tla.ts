// The X11 background route between events (crates/omo-computer-backend-x11): input/mod.rs holds a
// press until its release arrives and then sends the whole click, raw/stop.rs may stop the session
// between any two events, the window may change hands at any moment, and mark/mod.rs takes the
// agent's cursor down for a read of the screen and puts it back.
type Press = "none" | "waiting"
type Owner = "listed" | "other"

let aimed = false
let press: Press = "none"
let owner: Owner = "listed"
let stopped = false

// What the application received.
let downs = 0
let ups = 0
let sentAfterStop = false
let sentToOther = false
let sentFromTwoCalls = false
// The call the waiting press belongs to, and the call running now.
let call = 0
let pressCall = 0

// The cursor: what the owner asked for, what the screen shows, and a read in progress.
let wanted = false
let shown = false
let reading = false
let frameHasMark = false

export function startCall() {
  if (stopped || call >= 2) return
  call += 1
  // The aim is the first event of every call: a press still waiting is dropped here.
  aimed = owner === "listed"
  press = "none"
}

export function pressDown() {
  if (stopped || !aimed || press !== "none") return
  press = "waiting"
  pressCall = call
}

export function release() {
  if (stopped || !aimed || press !== "waiting") return
  press = "none"
  // The owner is read again right before the click is sent.
  if (owner !== "listed") return
  if (downs >= 2) return
  downs += 1
  ups += 1
  sentAfterStop = sentAfterStop || stopped
  sentToOther = sentToOther || owner !== "listed"
  sentFromTwoCalls = sentFromTwoCalls || pressCall !== call
}

// The call ends early (the user, a refusal) with its press still waiting.
export function abandon() {
  aimed = false
}

export function windowChangesHands() {
  owner = "other"
}

export function stopChord() {
  stopped = true
}

export function draw() {
  if (reading) return
  wanted = true
  shown = true
}

export function clear() {
  if (reading) return
  wanted = false
  shown = false
}

export function startRead() {
  if (reading) return
  reading = true
  shown = false
}

export function finishRead() {
  if (!reading) return
  frameHasMark = frameHasMark || shown
  shown = wanted
  reading = false
}

export const noButtonIsLeftDown = () => downs === ups
export const nothingIsSentAfterAStop = () => !sentAfterStop
export const nothingIsSentToAnotherProcess = () => !sentToOther
export const aClickBelongsToOneCall = () => !sentFromTwoCalls
export const noFrameHoldsTheMark = () => !frameHasMark
export const aReadLeavesTheMarkAsItWas = () => reading || shown === wanted
