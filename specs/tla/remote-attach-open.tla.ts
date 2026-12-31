// #14931. One own-device attach over remote/attach-open.ts attachLocal and attachedWithin. The caller's abort or deadline,
// the client's close, the engine's death and a late open can land in any await gap. A call that answered an error, and a
// client that closed, must leave no attach at the engine. Left out: the lookup before the open, and the records.
type Body = "opening" | "resumed" | "detaching" | "snapshot" | "ended"
type Answer = "none" | "ok" | "error"
let body: Body = "opening"
let held = false // the engine holds this call's attach
let dead = false // the engine is gone
let opened = false // attachedWithin's `opened`
let abandoned = false // attachedWithin's `abandoned`
let result: Answer = "none" // what the body returned
let race: Answer = "none" // what withinDeadline settled with
let answer: Answer = "none" // what the caller got
let released = false // the caller detached its handle
let closed = false // core.closed aborted
let watching = false // attachLocal's release listens to core.closed

// The transport's open resolves: the engine now holds the attach.
export function openArrives() {
  if (body !== "opening" || held || dead) return
  held = true
}
// `opened = attached; if (abandoned) await attached.detach()`
export function resumeOpen() {
  if (body !== "opening" || !held) return
  watching = !closed // an aborted signal never fires a listener added later
  opened = true
  body = abandoned ? "detaching" : "snapshot"
}
export function lateDetach() {
  if (body !== "detaching") return
  held = false
  body = "snapshot"
}
// `await attached.snapshot; if (abandoned) return failure`
export function snapshotArrives() {
  if (body !== "snapshot") return
  result = abandoned ? "error" : "ok"
  body = "ended"
}
export function openFails() {
  if (body !== "opening" || held) return
  result = "error"
  body = "ended"
}
export function engineDies() {
  if (dead) return
  dead = true
  held = false
  if (body === "opening") {
    result = "error"
    body = "ended"
  }
}
// withinDeadline: the first of the body and the caller's abort or deadline wins.
export function bodyWins() {
  if (race !== "none" || result === "none") return
  race = result
}
export function deadlineOrAbort() {
  if (race !== "none") return
  race = "error"
}
// `if (outcome.kind === "error") { abandoned = true; opening?.abort(); void opened?.detach() }`
export function answerCaller() {
  if (race === "none" || answer !== "none") return
  answer = race
  if (race === "error") {
    abandoned = true
    if (opened) held = false
  }
}
// client.close(): withinDeadline's signal settles the call, and the release listener detaches an open attach.
export function clientCloses() {
  if (closed) return
  closed = true
  if (race === "none") race = "error"
  if (watching) held = false
}
export function callerDetaches() {
  if (answer !== "ok" || released) return
  released = true
  held = false
}

const settled = () => answer !== "none" && body === "ended"
export const errorLeavesNoAttach = () => !(settled() && answer === "error" && held)
export const okIsHeld = () => !(answer === "ok" && !released && !dead && !closed) || held
export const closeLeavesNoAttach = () => !(settled() && closed && held)
export const detachReleases = () => !released || !held
