// #17421: child-process.js runChild, after the launcher chose async spawn.
// #17542 re-check: the launcher's lazy command dispatch leaves spawnSenpi's execve/runChild choice unchanged.
// Excludes execve, signal delivery by the OS and failures inside caller hooks.
// Two notifications suffice to race a relay or second shutdown with expiry.
type Notice = "term" | "hup" | "interrupt" | "relay"
type Result = "waiting" | "status" | "signal" | "error" | "expired"

let started = false
let windows = false
let listeners = false
let notices = 0
let first: Notice | "none" = "none"
let timer: Notice | "none" = "none"
let forwardedInterrupt = false
let forwards = 0
let expectedForwards = 0
let reported: Notice | "none" = "none"
let pipeExit: "status" | "signal" | "none" = "none"
let result: Result = "waiting"
let completions = 0

/** @fair */
export function spawn(win32: boolean, throws: boolean) {
  if (started) return
  started = true
  windows = win32
  listeners = !win32
  if (throws) settle("error")
}

function forward(signal: Notice) {
  if (signal === "interrupt") forwardedInterrupt = true
  forwards++
}

export function notify(signal: Notice) {
  if (!listeners || notices === 2) return
  notices++
  if (signal !== "interrupt") expectedForwards++
  if (signal === "relay") {
    forward(signal)
    return
  }
  if (first === "none") first = signal
  if (signal !== "interrupt") forward(signal)
  if (timer === "none") timer = signal
}

function settle(outcome: Result) {
  if (result !== "waiting") return
  completions++
  listeners = false
  timer = "none"
  result = outcome
}

export function expire() {
  if (timer === "none") return
  reported = timer
  settle("expired")
}

// A child can exit with a captured pipe still open. The grace timer can
// win during drain. End and drain timeout lead to the same finish callback.
export function exitWithOpenPipe(outcome: "status" | "signal") {
  if (!started || result !== "waiting" || pipeExit !== "none") return
  pipeExit = outcome
}

// Conditional progress: the child eventually exits or reports an error,
// or a pending drain finishes. Late callbacks still pass through settle.
/** @fair */
export function finish(outcome: "status" | "signal" | "error") {
  if (!started) return
  if (pipeExit !== "none" && outcome !== "error") settle(pipeExit)
  else settle(outcome)
}

export const retainsExitDuringDrain = () =>
  pipeExit === "none" || (result !== "status" && result !== "signal") || result === pipeExit
export const oneCompletion = () => completions <= 1
export const cleanupOnSettlement = () => result === "waiting" || (!listeners && timer === "none")
export const windowsOnlyWaits = () => !windows || (!listeners && notices === 0)
export const interruptNotRepeated = () => !forwardedInterrupt
export const relayAndShutdownForwarded = () => forwards === expectedForwards
export const firstShutdownOwnsGrace = () => result !== "waiting" || timer === first
export const expiryReportsOriginal = () => result !== "expired" || (first !== "none" && reported === first)
/** @eventually */
export const completes = () => result !== "waiting"
