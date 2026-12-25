// One foreground input across four processes: the host, the SDK in it, the engine and the overlay helper. Each may
// stop at any step, by a crash or SIGKILL, and the engine and the helper may also hang.
// Models packages/omo-computer-sdk/src/{engine,child-process,desktop-hold}.ts, crates/omo-computer-engine/src/stdio.rs
// and running.rs, crates/omo-computer-session/src/lease.rs (a record counts only while its writer lives) and
// crates/omo-computer-backend-macos/src/presence/client.rs over native/omo-computer-presence-helper.m.
//
// The host and the SDK are one process: `host` is both. Why a lease ends and in which order it does is in
// computer-lease-end.tla.ts; here the return is one step that may fail.
//
// A hang is one of the thread that works. The engine's reader and the helper's reader are threads of their own and go
// on, so a process that is stopped whole is left out. What a process may still take after its input ended is time, and
// here only a hung one takes too long.
//
// What the product does not promise, so no property below says it: with its host gone, an engine that hangs or crashes,
// or whose return fails, leaves the desktop where the lease put it, and nobody tells the user.

let host: "up" | "gone" = "up"
let engine: "running" | "hung" | "exited" | "faulted" = "running"
let helper: "off" | "up" | "hung" | "gone" = "off"

/** The call as the SDK sees it. `cancelling` has the grace timer. */
let call: "new" | "sent" | "cancelling" | "settled" = "new"
/** The call as the engine sees it. */
let run: "none" | "running" | "replied" = "none"
let cancelInPipe = false
let cancelRequested = false
let isKilled = false
/** The SDK's end of the engine's stdin. */
let stdin: "open" | "ended" = "open"
/** The engine's reader came to the end of it. */
let hasReadAll = false

let held = false
let isKeyDown = false
let hasPressed = false
let desktop: "home" | "lease" = "home"
let border = false

/** `DesktopHold`: an input was answered, and the desktop is not known to be back. */
let mayHold = false
let hasSeenExit = false
let isTold = false
/** A return failed, and no answer has said so yet. */
let isUnsaid = false
let replySaysLeft = false

let acknowledged = false
let sentAfterAcknowledge = false
let sentAfterTheEnd = false
let gaveBackTwice = false
let hasGivenBack = false

const isLive = () => engine === "running" || engine === "hung"
const isAwaited = () => call === "sent" || call === "cancelling"

// When each step that nobody has to ask for can be taken.
const canKill = () => host === "up" && !isKilled && isLive() && (call === "cancelling" || stdin === "ended")
const canReceive = () => host === "up" && run === "replied" && !hasSeenExit && isAwaited()
const canSeeExit = () => host === "up" && !isLive() && !hasSeenExit && (isKilled || !canReceive())
const canReadCancel = () => engine === "running" && cancelInPipe
const canReadToTheEnd = () => isLive() && stdin === "ended" && !hasReadAll
const canEndOverdue = () => engine === "hung" && hasReadAll
const canBegin = () => engine === "running" && run === "none" && call !== "new" && !hasReadAll
const canReleaseKey = () => engine === "running" && run === "running" && isKeyDown
const isInterrupted = () => cancelRequested || (held && helper === "gone")
const canEndCall = () => engine === "running" && run === "running" && (isInterrupted() || !isKeyDown)
const canEndLease = () => engine === "running" && run !== "running" && held
const canExit = () => engine === "running" && hasReadAll && run !== "running"
const canHelperEnd = () => (helper === "up" || helper === "hung") && !isLive()

/** Nothing moves any more unless somebody does something new. */
const isQuiet = () =>
  !(canKill() || canReceive() || canSeeExit() || canReadCancel() || canReadToTheEnd() || canEndOverdue()) &&
  !(canBegin() || canReleaseKey() || canEndCall() || canEndLease() || canExit() || canHelperEnd())

// The host.

export function sendInput(): void {
  if (host !== "up" || call !== "new" || stdin === "ended" || !isLive()) return
  call = "sent"
}

export function abort(): void {
  if (host !== "up" || call !== "sent" || isKilled) return
  call = "cancelling"
  cancelInPipe = true
}

/** The grace of a cancel or of `close` is over. */
export function kill(): void {
  if (!canKill()) return
  isKilled = true
  engine = "faulted"
}

/** Also what the release at the end of a run comes to: the engine gives everything back. */
export function close(): void {
  if (host !== "up" || stdin === "ended") return
  if (call === "sent") cancelInPipe = true
  stdin = "ended"
}

export function receiveReply(): void {
  if (!canReceive()) return
  acknowledged = call === "cancelling"
  call = "settled"
  mayHold = true
  if (replySaysLeft) isTold = true
  cancelInPipe = false
}

/** `close` of the process: every line it wrote was read, unless the SDK killed it. */
export function seeExit(): void {
  if (!canSeeExit()) return
  hasSeenExit = true
  const wasRunning = isAwaited()
  if (engine === "faulted" && (mayHold || wasRunning)) isTold = true
  if (wasRunning) {
    acknowledged = call === "cancelling"
    call = "settled"
  }
}

export function hostDies(): void {
  if (host !== "up") return
  host = "gone"
  stdin = "ended"
}

// The engine.

export function readCancel(): void {
  if (!canReadCancel()) return
  cancelInPipe = false
  // One that comes after the reply was made is too late.
  if (run === "running") cancelRequested = true
}

/** Whatever waits before it, and whatever the loop does. A cancel before it has nothing more to say. */
export function readToTheEnd(): void {
  if (!canReadToTheEnd()) return
  hasReadAll = true
  cancelInPipe = false
  if (run === "running") cancelRequested = true
}

/** `OUTLIVES_HOST` is over. */
export function endOverdue(): void {
  if (!canEndOverdue()) return
  engine = "faulted"
}

export function beginCall(): void {
  if (!canBegin()) return
  run = "running"
}

export function takeLease(): void {
  if (engine !== "running" || run !== "running" || cancelRequested || held || hasGivenBack || helper === "gone") return
  held = true
  desktop = "lease"
  border = true
  helper = "up"
}

/** One key stands for the call's input: every call ends. */
export function press(): void {
  if (engine !== "running" || run !== "running" || cancelRequested || !held || hasPressed) return
  if (acknowledged) sentAfterAcknowledge = true
  if (hasReadAll) sentAfterTheEnd = true
  hasPressed = true
  isKeyDown = true
}

export function releaseKey(): void {
  if (!canReleaseKey()) return
  isKeyDown = false
}

/** The call is done, or its next wait sees the cancel or the lost border. */
export function endCall(succeeds: boolean): void {
  if (!canEndCall()) return
  if (isInterrupted()) giveBack(succeeds)
  run = "replied"
  replySaysLeft = isUnsaid
  isUnsaid = false
  cancelRequested = false
}

function giveBack(succeeds: boolean): void {
  isKeyDown = false
  if (!held) return
  if (hasGivenBack) gaveBackTwice = true
  hasGivenBack = true
  if (succeeds) desktop = "home"
  else isUnsaid = true
  // A helper that does not answer in time is killed, and its border with it.
  if (helper === "hung") helper = "gone"
  border = false
  held = false
}

/** Between two calls: the idle limit, or a border that is gone. Nobody waits for an answer. */
export function endIdleLease(succeeds: boolean): void {
  if (!canEndLease()) return
  giveBack(succeeds)
}

/** The loop is told of the end after the call that runs. A request it has not begun by then is dropped. */
export function exitAtEndOfInput(succeeds: boolean): void {
  if (!canExit()) return
  giveBack(succeeds)
  if (helper !== "off") helper = "gone"
  engine = isUnsaid ? "faulted" : "exited"
}

export function engineHangs(): void {
  if (engine !== "running") return
  engine = "hung"
}

export function engineCrashes(): void {
  if (!isLive()) return
  engine = "faulted"
}

// The overlay helper.

/** On a request. */
export function helperHangs(): void {
  if (helper !== "up" || !isLive()) return
  helper = "hung"
}

export function helperDies(): void {
  if (helper !== "up" && helper !== "hung") return
  helper = "gone"
  border = false
}

/** Its engine's end of the pipe is gone. Its reader sees that also beside a request that hangs. */
export function helperSeesTheEnd(): void {
  if (!canHelperEnd()) return
  helper = "gone"
  border = false
}

export const noInputAfterTheCancelWasAcknowledged = () => !sentAfterAcknowledge

export const aLivingHostIsToldOfADesktopLeft = () => host === "gone" || !hasSeenExit || desktop === "home" || isTold

export const aLivingHostIsToldOfAKeyLeft = () => host === "gone" || !hasSeenExit || !isKeyDown || isTold

export const theDesktopIsGivenBackOnce = () => !gaveBackTwice

/** Its slot and its window records go with it: they name a session whose lock file the system unlocks with the process. */
export const noEngineOutlivesItsHostOrTheWork = () => !isQuiet() || (host === "up" && stdin === "open") || !isLive()

/** The one event that was on its way when the host died is not taken back. */
export const noInputAfterTheEndOfInputWasRead = () => !sentAfterTheEnd

export const noHelperSurvivesItsEngine = () => !isQuiet() || isLive() || helper === "off" || helper === "gone"

export const everyCancelIsAnswered = () => !isQuiet() || host === "gone" || call !== "cancelling"
