// #17927 round 2: a session can be compacting, have two switches announced (concurrent
// newSession/switchSession), and be shutting down at the same time. Each fact keeps its own
// flag/counter; the runtime sees the strongest active mark (shutdown > switch > compact), and
// the buffered completion is released only when every fact is gone (or dropped when a different
// session starts).
//
// Scope: this model does NOT cover fork announcements (session_before_fork), tree navigation
// (session_before_tree/session_tree), reload (which replaces the extension), extension throws,
// liveness, or an engine that never sends the closing event as a general path. The one planted
// lost-closing-event case (loseSwitchClose) states what happens today: the buffer stays held
// through compaction end and shutdown until session_start drops or delivers it (reload is
// outside this model).
type Transition = "none" | "compacting" | "session_switching" | "session_shutdown"
type Session = "a" | "b"

let session: Session = "a"
let compacting = false
let switches = 0
let shutdown = false
let buffered = false
let delivered = false
let dropped = false
let lostSwitch = false
let mark: Transition = "none"

function active() {
  return compacting || switches > 0 || shutdown
}

function strongest(): Transition {
  if (shutdown) return "session_shutdown"
  if (switches > 0) return "session_switching"
  if (compacting) return "compacting"
  return "none"
}

function sync(sessionId: Session) {
  if (compacting || switches > 0 || shutdown) {
    mark = strongest()
    return
  }
  mark = "none"
  if (!buffered) return
  buffered = false
  if (sessionId === session) delivered = true
  else dropped = true
}

export function complete() {
  if (delivered || dropped || buffered || !active()) return
  buffered = true
}

export function announceCompact() {
  if (session !== "a" || delivered || dropped || compacting) return
  compacting = true
  sync("a")
}

export function announceSwitch() {
  if (session !== "a" || delivered || dropped || switches >= 2) return
  switches++
  sync("a")
}

export function announceShutdown() {
  if (session !== "a" || delivered || dropped || shutdown) return
  shutdown = true
  sync("a")
}

export function compactEnd() {
  if (delivered || dropped || !compacting) return
  compacting = false
  sync("a")
}

export function switchFail() {
  if (delivered || dropped || switches === 0 || lostSwitch) return
  switches--
  sync("a")
}

// The engine never sends session_switch_failed: the switch fact persists until a session_start.
export function loseSwitchClose() {
  if (delivered || dropped || switches === 0 || lostSwitch) return
  lostSwitch = true
}

export function replaceSession() {
  if (session !== "a" || delivered || dropped || !active()) return
  const hadBuffer = buffered
  session = "b"
  compacting = false
  switches = 0
  shutdown = false
  lostSwitch = false
  mark = "none"
  if (hadBuffer) {
    buffered = false
    dropped = true
  }
}

export function resumeSame() {
  if (session !== "a" || delivered || dropped) return
  const hadBuffer = buffered
  compacting = false
  switches = 0
  shutdown = false
  lostSwitch = false
  mark = "none"
  if (hadBuffer) {
    buffered = false
    delivered = true
  }
}

export const deliversOnlyWhenIdle = () => !delivered || (!compacting && switches === 0 && !shutdown)
export const markerIsStrongest = () => mark === strongest()
export const oneOutcome = () => !(delivered && dropped) && !(delivered && buffered) && !(dropped && buffered)
export const oldResultDroppedOnReplacement = () => session === "a" || !delivered
export const dropNeedsReplacement = () => !dropped || session === "b"
export const lostEventKeepsBufferHeld = () => !lostSwitch || (!delivered && !dropped && switches > 0)
