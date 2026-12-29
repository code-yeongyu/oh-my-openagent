// #17462: createExecutionModeGate with store admission, a single spawn and
// at most one admitted pre-warm. Admission returns a boolean; probes settle.
type Mode = "pending" | "process" | "in-process"
type Answer = "process" | "in-process" | "error"
type Spawn = "idle" | "admitting" | "joining" | "probing" | "done"
let spawn: Spawn = "idle"
let warm: "idle" | "pending" | "failed" | "answered" = "idle"
let admitted = false
let refused = false
let probes = 0
let session: Mode = "pending"
let child: Mode = "pending"
let fallback = false
let warmAnswer: Mode = "pending"

function reuse() {
  child = session
  spawn = "done"
}

function probe() {
  probes++
  spawn = "probing"
}

export function prewarm() {
  if (warm !== "idle" || spawn === "probing" || session !== "pending") return
  warm = "pending"
  probes++
}

/** @fair */
export function ensure() {
  if (spawn !== "idle") return
  if (session !== "pending") reuse()
  else spawn = warm === "pending" ? "joining" : "admitting"
}

/** @fair */
export function admit(ok: boolean) {
  if (spawn !== "admitting") return
  admitted = ok
  if (!ok) {
    refused = true
    child = "process"
    spawn = "done"
  } else if (session !== "pending") reuse()
  else if (warm === "pending") spawn = "joining"
  else probe()
}

/** @fair */
export function warmResult(answer: Answer) {
  if (warm !== "pending") return
  if (answer === "error") {
    warm = "failed"
    if (spawn === "joining") {
      if (admitted) probe()
      else spawn = "admitting"
    }
  } else {
    warm = "answered"
    warmAnswer = answer
    session = answer
    if (spawn === "joining") reuse()
  }
}

/** @fair */
export function result(answer: Answer) {
  if (spawn !== "probing") return
  fallback = answer === "error"
  session = answer === "error" ? "in-process" : answer
  reuse()
}

export const noSecondAsk = () => probes <= (warm === "failed" ? 2 : 1)
export const retainsWarmAnswer = () => warm !== "answered" || session === warmAnswer
export const admissionBeforeProbe = () => spawn !== "probing" || admitted
export const noReadmission = () => spawn !== "admitting" || !admitted
export const refusalRoutesToHost = () => !refused || child === "process"
export const onlyAnswersSettle = () => session === "pending" || warm === "answered" || (admitted && spawn === "done")
export const ensureFailureFallsBack = () => !fallback || session === "in-process"
export const stableDecision = () => spawn !== "done" || refused || (session !== "pending" && child === session)
/** @eventually */
export const resolves = () => spawn === "done"
