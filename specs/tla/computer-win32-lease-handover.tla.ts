// A Windows lease that begins while the hooks of the last one still keep a key from the apps
// (crates/omo-computer-backend-win32/src/guard/judge/drain.rs, and `arm` in guard/mod.rs). One lease by
// itself, with its signals and its polls: computer-win32-input-guard.tla.ts.
//
// The new lease takes the drain over in two steps: `arm` puts the new hooks in, and the old hooks'
// thread settles the one event it still had, or is lost with it. Both use one set of keys (report.rs,
// `down`). Windows asks the hooks about one event at a time, so nothing else happens to the key in
// between. A drain of a lease before the last one is that same key.
//
// One key only. That each key keeps the limit of the lease that withheld it is shown on the real guard,
// with a key per lease (guard/tests/takeover.rs): a second key here would multiply the states.
//
// The key is Escape or another one. Every lease holds, so no other press ends it by itself.
type Session = "idle" | "armed"
type Watcher = "watching" | "removing" | "done"
type Thread = "answers" | "away" | "ended"
type Event = "none" | "press" | "release"

let session: Session = "idle"
let watcher: Watcher = "done"
let thread: Thread = "ended"
let hooked = false

// This lease: a withheld press whose key is down, and the word of report.rs.
let down = false
let ended = true
let closed = true
let limit = false
let event: Event = "none"
// The key was down in the apps as this lease began.
let before = false

let isEscape = false

// The key is still in the set of an earlier lease, whether that one's limit has passed, and the event
// its hooks' thread has not settled.
let taken = false
let takenLimit = false
let oldEvent: Event = "none"

// The user's finger on the key, and whether an app believes it is down.
let keyDown = false
let appDown = false

// What the properties look at. `carried`: the finger is down since a press that an earlier lease
// withheld, within that one's limit.
let carried = false
let carriedCounted = false
let pressSwallowed = false
let unheard = false
let escapeUnheard = false
// This lease withheld a press of the key that is down, and the apps got only its release.
let heard = false
let strayRelease = false
// An Escape ended this lease. How long it keeps the repeats then: computer-win32-input-guard.tla.ts.
let stopped = false
let leaked = false

const takenDrains = () => taken && !takenLimit

// mod.rs, `arm`, up to the new hooks being in. os.rs, `begin`: the keys the apps saw go down are theirs.
export function theKeyIsEscape() {
  if (session !== "idle" || event !== "none" || keyDown || appDown || taken || hooked) return
  isEscape = true
}

export function arm() {
  if (session !== "idle" || oldEvent !== "none") return
  if (event !== "none" && !(hooked && !closed)) return
  // An absence shows in when the last hooks' thread ran (report.rs, `ran_within`), and it is lost then.
  const lives = !closed && thread === "answers"
  const seen = !lives && (down || taken)
  const last = lives && hooked && ended && down
  carried = lives && keyDown && !limit && (last || carried)
  if (last) takenLimit = limit
  // report.rs, `taking_over`: an older drain that is over is left behind.
  taken = lives && (last || takenDrains())
  oldEvent = event
  event = "none"
  session = "armed"
  watcher = "watching"
  thread = "answers"
  hooked = true
  down = false
  heard = false
  stopped = false
  ended = false
  closed = false
  before = appDown || seen
  limit = false
}

// The hooks are out and nobody looks at the rest any more.
function isOver() {
  hooked = false
  closed = true
  ended = true
  down = false
  thread = "ended"
  watcher = "done"
  before = false
  limit = false
  taken = false
  takenLimit = false
  carried = false
}

function reachesTheApps(kind: Event) {
  if (kind === "press") {
    appDown = true
    if (carried && !isEscape) carriedCounted = true
  }
  if (kind === "release") appDown = false
}

const inFlight = () => event !== "none" || oldEvent !== "none"

// Windows asks the hooks while they are in and their thread runs; otherwise the event passes on.
function arrives(kind: Event) {
  if (!hooked || thread !== "answers") {
    reachesTheApps(kind)
    return
  }
  event = kind
}

export function userPressesTheKey() {
  if (inFlight() || keyDown) return
  keyDown = true
  arrives("press")
}

/** The keyboard repeats a key that is held; to the judge it is a press like the first. @fair */
export function theKeyRepeats() {
  if (inFlight() || !keyDown) return
  arrives("press")
}

export function userReleasesTheKey() {
  if (inFlight() || !keyDown) return
  keyDown = false
  carried = false
  arrives("release")
}

// The last hooks' thread, drain.rs, `drain`. A key that comes up leaves the set for both leases.
/** @fair */
export function oldThreadSettles() {
  if (oldEvent === "none") return
  const kind = oldEvent
  oldEvent = "none"
  const keep = takenDrains()
  if (kind === "release") taken = false
  if (!keep) reachesTheApps(kind)
  // report.rs, `seen`: the new judge read which keys are down before this one was.
  if (!keep && kind === "press") before = true
}

// That thread is away. Its watcher closes the last report before Windows gives up on the event, so the
// new judge counts every key as one the apps saw (drain.rs, `go_on`).
export function oldThreadIsLost() {
  if (oldEvent === "none") return
  const kind = oldEvent
  oldEvent = "none"
  before = true
  taken = false
  carried = false
  reachesTheApps(kind)
}

// drain.rs, `go_on`: a key of an earlier lease is no input to this one within that one's limit.
function goesOn(kind: Event) {
  const keep = !takenLimit && !(kind === "release" && before)
  if (kind === "press" && !carried && !takenLimit) pressSwallowed = true
  if (kind === "press" && isEscape && !ended) escapeUnheard = true
  if (kind === "press" && takenLimit && !ended) unheard = true
  if (kind === "release") {
    taken = false
    before = false
  }
  if (!keep) reachesTheApps(kind)
}

// drain.rs, `drain`, and the same for a repeat that was in flight when the lease ended.
function isDrained(kind: Event) {
  if (down && !closed && !limit) {
    if (kind === "release") down = false
    return
  }
  if (down && !closed && !limit) leaked = true
  down = false
  reachesTheApps(kind)
}

/** judge.rs, `settle`. @fair */
export function settle() {
  if (event === "none" || thread === "away") return
  const kind = event
  event = "none"
  // Past the old limit the key is out of the set, and its press is this lease's to judge.
  if (kind === "press" && takenLimit) taken = false
  // judge/drain.rs, `go_on`: an Escape is one to this lease too. Recorded, it leaves the old set.
  if (kind === "press" && isEscape && !ended && !closed) taken = false
  if (taken && !closed) {
    goesOn(kind)
    return
  }
  if (closed || ended) {
    isDrained(kind)
    return
  }
  if (kind === "release") {
    const keep = down && !before
    if (heard && !before && !keep) strayRelease = true
    heard = false
    down = false
    before = false
    if (!keep) reachesTheApps(kind)
    return
  }
  if (carried && !isEscape) carriedCounted = true
  if (!before) down = true
  heard = true
  if (isEscape) stopped = true
}

/** judge.rs, `DRAIN_WITHIN` after the end of this lease. @fair */
export function timeIsOver() {
  if (limit || !hooked || !ended || takenDrains()) return
  limit = true
}

/** The same after the end of the earlier lease, which is before that of this one. @fair */
export function takenTimeIsOver() {
  if (!takenDrains()) return
  takenLimit = true
  carried = false
}

export function threadStalls() {
  if (thread !== "answers" || closed) return
  thread = "away"
  carried = false
}

// judge.rs, `wakes`: the first thing the thread learns is how long it was away, and the guard is lost.
export function threadComesBack() {
  if (thread !== "away") return
  thread = "answers"
  closed = true
}

/** Windows waits only so long for a thread that is away, then the apps get the event. @fair */
export function windowsStopsWaiting() {
  if (event === "none" || thread !== "away") return
  const kind = event
  event = "none"
  reachesTheApps(kind)
}

/** mod.rs, the watcher in `arm`. @fair */
export function watcherCloses() {
  if (watcher !== "watching") return
  if (thread === "answers" && !closed && !(ended && (limit || !(down || takenDrains())))) return
  closed = true
  watcher = "removing"
}

/** mod.rs, `finish`, its last line. @fair */
export function watcherRemoves() {
  if (watcher !== "removing") return
  hooked = false
  watcher = "done"
  if (session === "idle") isOver()
}

// mod.rs, `disarm`. With nothing down the hooks go in the same call.
export function disarm() {
  if (session !== "armed") return
  ended = true
  limit = false
  session = "idle"
  if (!(down || takenDrains()) || closed) isOver()
}

export const hooksOutliveALeaseOnlyToDrain = () => session !== "idle" || !hooked || (ended && watcher !== "done")

export const noUserKeyStaysDown = () => keyDown || !appDown || event === "release" || oldEvent === "release"

export const aKeyTakenOverIsNoInputOfTheNextLease = () => !carriedCounted

export const aNewPressIsNeverTakenForAnOldOne = () => !pressSwallowed

export const aPressPastTheOldLimitIsThisLeasesInput = () => !unheard

export const anEscapeIsAlwaysOneToThisLease = () => !escapeUnheard

export const theReleaseOfAWithheldPressReachesNoApp = () => !strayRelease

export const aDrainedKeyIsNotSeen = () => !leaked

const _hooksAreOut = () => !hooked || (thread === "answers" && !closed && !ended)

/** @leadsTo _hooksAreOut */
export const aDrainEnds = () => hooked && ended

const _keyIsTheUsers = () => !keyDown || appDown || !taken

/** @leadsTo _keyIsTheUsers */
export const aKeyIsTheUsersPastTheOldLimit = () => keyDown && taken && takenLimit
