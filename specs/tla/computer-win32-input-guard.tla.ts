// The Windows lease input guard (crates/omo-computer-backend-win32/src/guard). Three threads run at
// their own pace: the hooks' thread judges one event at a time, the watcher follows that thread's
// beat, and the session polls and disarms, or is too busy ever to do so. Between any two steps of one
// thread the others go on.
//
// An event is judged in two steps, `Judge::weigh` and `Judge::settle`. It is withheld only if the
// report takes its record, and an ended or closed report takes none, in one atomic word (report.rs).
// os.rs, `keyboard` and `mouse`, return the verdict after both.
//
// A lease that begins during the drain of this one: computer-win32-lease-handover.tla.ts.
type Session = "idle" | "armed" | "polling" | "ending"
type Watcher = "watching" | "removing" | "done"
type Thread = "answers" | "away" | "ended"
type Phase = "guarding" | "yielded" | "stopped"
type Event = "none" | "escape" | "press" | "release"

let session: Session = "idle"
let watcher: Watcher = "done"
let thread: Thread = "ended"
let hold = false
let hooked = false

// report.rs: the word, and `down`, a key in the set of withheld ones. One step here, each its own in
// computer-win32-held-keys.tla.ts.
let escape = false
let down = false
let ended = true
let closed = true

// The judge: the event it weighed and has not settled, its phase, and what it knows of one key.
let event: Event = "none"
let phase: Phase = "guarding"
let before = false
// The time is over that the guard gives the end it saw last: judge.rs, `RESTORE_WITHIN` after a key,
// `DRAIN_WITHIN` after an Escape or the end of the lease.
let limit = false

// The user's finger on the key, and whether an app believes it is down.
let keyDown = false
let appDown = false

// What the properties look at.
let lossRead = false
let unread = false
let lost = false
let engineActedAfterEnd = false
let calledHealthy = false
let leaked = false
// mod.rs, `arm`. os.rs, `begin`: the keys the apps saw go down are theirs.
export function arm(holdPolicy: boolean) {
  if (session !== "idle" || hooked || event !== "none") return
  session = "armed"
  watcher = "watching"
  thread = "answers"
  hold = holdPolicy
  hooked = true
  escape = false
  down = false
  ended = false
  closed = false
  phase = "guarding"
  before = appDown
  limit = false
  unread = false
}

// The hooks are out and nobody looks at the rest any more.
function isOver() {
  hooked = false
  closed = true
  ended = true
  escape = false
  down = false
  thread = "ended"
  watcher = "done"
  phase = "guarding"
  hold = false
  before = false
  limit = false
  lossRead = false
}

function reachesTheApps(kind: Event) {
  if (kind === "press") appDown = true
  if (kind === "release") appDown = false
}

// Windows asks the hooks while they are in and their thread runs; otherwise the event passes on.
function arrives(kind: Event) {
  if (!hooked || thread === "away" || thread === "ended") {
    reachesTheApps(kind)
    return
  }
  event = kind
}

// An Escape stands for its press and its release. Left out: one that comes after the end. It passes like
// any key, but the checker knows weak fairness only and would let one after the other keep the hooks'
// thread from a key's repeat.
export function userPressesEscape() {
  if (event !== "none" || phase === "stopped" || (hooked && ended)) return
  arrives("escape")
}

export function userPressesTheKey() {
  if (event !== "none" || keyDown) return
  keyDown = true
  arrives("press")
}

/** The keyboard repeats a key that is held; to the judge it is a press like the first. @fair */
export function theKeyRepeats() {
  if (event !== "none" || !keyDown) return
  arrives("press")
}

export function userReleasesTheKey() {
  if (event !== "none" || !keyDown) return
  keyDown = false
  arrives("release")
}

// judge.rs, `decide`: its input is recorded nowhere, so one step does.
export function enginePresses() {
  if (session !== "armed" || !hooked || closed || thread !== "answers" || event !== "none") return
  if (phase === "guarding" && unread) engineActedAfterEnd = true
}

// drain.rs, `drain`, and the same for a repeat that was in flight when the lease ended.
function isDrained(kind: Event) {
  if (down && kind !== "escape" && !closed && !limit) {
    if (kind === "release") down = false
    return
  }
  if (kind !== "escape" && down && !closed && !limit) leaked = true
  if (kind !== "escape") down = false
  reachesTheApps(kind)
}

// judge.rs, `settle` with `Report::record`: one step, and the verdict comes after it.
/** @fair */
export function settle() {
  if (event === "none" || thread === "away") return
  const kind = event
  event = "none"
  if (closed || ended) {
    isDrained(kind)
    return
  }
  if (kind === "release") {
    const keep = down && !before
    down = false
    before = false
    if (!keep) reachesTheApps(kind)
    return
  }
  // Only the repeats of what is still down are kept after an Escape, and everything after a key.
  if (phase === "stopped" && (kind !== "press" || !down || limit)) {
    if (kind !== "escape") down = false
    reachesTheApps(kind)
    return
  }
  if (phase === "yielded" && limit && kind !== "escape") {
    down = false
    reachesTheApps(kind)
    return
  }
  if (kind === "escape") {
    escape = true
    unread = true
    phase = "stopped"
    limit = false
    return
  }
  if (phase === "guarding" && !hold) {
    phase = "yielded"
  }
  if (!before) down = true
}

/** @fair */
export function timeIsOver() {
  if (limit || !hooked || (phase === "guarding" && !ended)) return
  limit = true
}

// One absence loses the guard for good, so a second one would change nothing.
export function threadStalls() {
  if (thread !== "answers" || closed) return
  thread = "away"
}

// judge.rs, `wakes`: the first thing the thread learns is how long it was away, and the guard is lost.
export function threadComesBack() {
  if (thread !== "away") return
  thread = "answers"
  closed = true
}

/**
 * Windows waits only so long for a thread that is away, then the apps get the event. The thread may
 * still record it when it runs again; then it is told as well, which harms nobody. @fair
 */
export function windowsStopsWaiting() {
  if (event === "none" || thread !== "away") return
  const kind = event
  event = "none"
  reachesTheApps(kind)
}

// Windows takes the hooks of a thread that ended.
export function threadEnds() {
  if (thread === "ended" || event !== "none") return
  thread = "ended"
  hooked = false
  if (session === "idle") isOver()
}

// mod.rs, the watcher in `arm`: `wait_for_loss` returned, for a lost beat or for a drain that is
// over, and `give_back` closes the report. A signal nobody read stays in it.
/** @fair */
export function watcherCloses() {
  if (watcher !== "watching") return
  if (thread === "answers" && !closed && !(ended && (limit || !down))) return
  closed = true
  watcher = "removing"
}

/** mod.rs, `give_back`, its second line. @fair */
export function watcherRemoves() {
  if (watcher !== "removing") return
  hooked = false
  watcher = "done"
  if (session === "idle") isOver()
}

// mod.rs, `poll`, first `is_closed`.
export function pollReadsTheLoss() {
  if (session !== "armed") return
  lossRead = closed
  session = "polling"
}

// mod.rs, `poll`, then `Report::take`: an Escape before a key, and a signal before the loss.
export function pollTakes() {
  if (session !== "polling") return
  if (escape) {
    escape = false
    unread = false
    session = "ending"
    return
  }
  // The key that ended the lease: nobody took it yet, or the session would be past this.
  if (phase === "yielded") {
    session = "ending"
    return
  }
  if (lossRead) {
    session = "ending"
    return
  }
  if (lossRead) calledHealthy = true
  lossRead = false
  session = "armed"
}

/** The session ends the lease for a reason of its own. */
export function sessionLetsGo() {
  if (session !== "armed") return
  session = "ending"
}

// mod.rs, `disarm`: `Report::end` ends the judging and answers what it held, in one atomic swap.
// Without a key down the hooks go in the same call.
export function disarm() {
  if (session !== "ending") return
  if (escape) unread = false
  if (unread) lost = true
  escape = false
  ended = true
  limit = false
  phase = "guarding"
  hold = false
  lossRead = false
  session = "idle"
  if (!down || closed) isOver()
}

// mod.rs, `drop`: at once, whatever is down.
export function drop() {
  if (session === "polling" || event !== "none") return
  unread = false
  isOver()
  session = "idle"
}

export const hooksOutliveALeaseOnlyToDrain = () => session !== "idle" || !hooked || (ended && watcher !== "done")

// Every Escape was withheld and is told, or it reached the app: `unread` is set by nothing else.
export const everyEscapeIsToldOrPasses = () => !lost && (session !== "idle" || !unread)

export const aClosedGuardKeepsNothing = () =>
  (watcher === "watching" || closed) && (!closed || !hooked || watcher !== "done")

export const theEngineStopsWithTheLease = () => !engineActedAfterEnd

export const aLostGuardIsNeverHealthy = () => !calledHealthy

export const noUserKeyStaysDown = () => keyDown || !appDown || event === "release"

export const aDrainedKeyIsNotSeen = () => !leaked

// A new lease has hooks of its own.
const _hooksAreOut = () => !hooked || (thread === "answers" && !closed && !ended)

/** @leadsTo _hooksAreOut */
export const awayThreadLosesItsHooks = () => hooked && (thread === "away" || closed)

/** @leadsTo _hooksAreOut */
export const aDrainEnds = () => hooked && ended

const _inputPasses = () => !hooked || phase !== "yielded" || limit

/** @leadsTo _inputPasses */
export const aBusySessionCannotKeepTheInput = () => hooked && phase === "yielded"

const _keyIsTheUsers = () => !keyDown || appDown || (session === "armed" && phase === "guarding")

/** @leadsTo _keyIsTheUsers */
export const aHeldKeyComesBack = () => keyDown && !appDown && (closed || ended || phase !== "guarding")
