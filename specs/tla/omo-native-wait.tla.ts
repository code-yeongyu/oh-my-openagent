// sdk-daemon.js: A and B stand for successful individual exit observations.
// A supervisor may replace A until the final inventory samples the directory.
// A timed-out child must close before return (waiting-host-call.js).
type Stage = "checkA" | "checkB" | "sweep" | "ending" | "failure" | "ok"
let phase: Stage = "checkA"
let back = false
let child = false
let timeout = false

export function replaceA() {
  if (phase !== "checkB" && phase !== "sweep") return
  back = true
}

/** @fair */
export function startCall() {
  if (child || phase === "ok" || phase === "failure") return
  child = true
}

/** @fair */
export function settle(callExpired: boolean) {
  if (!child || phase === "ending") return
  if (callExpired) {
    timeout = true
    phase = "ending"
    return
  }
  child = false
  if (phase === "checkA") phase = "checkB"
  else if (phase === "checkB") phase = "sweep"
  else phase = back ? "failure" : "ok"
}

/** @fair */
export function closeChild() {
  if (phase !== "ending") return
  child = false
  phase = "failure"
}

export const noStaleSuccess = () => phase !== "ok" || (!back && !timeout)
export const noRunningChild = () => (phase !== "failure" && phase !== "ok") || !child
/** @eventually */
export const settles = () => phase === "ok" || phase === "failure"
