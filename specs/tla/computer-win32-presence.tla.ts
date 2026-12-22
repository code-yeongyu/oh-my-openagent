// The Windows presence surface: a caller raises and lowers it, a window thread owns the marks,
// and the monitors can change at any moment. A change is heard only by a mark that exists, and a
// caller can stop waiting before the marks are up.
// raise.rs: read, create, recheck, answer, follow, lose, takeDown. surface.rs: raise, giveUp, lower, lowered.
type Layout = "one" | "two"
type Marks = "none" | "hidden" | "shown"
type Worker = "none" | "reading" | "creating" | "checking" | "answering" | "following" | "goingDown" | "ended"
type Caller = "idle" | "waiting" | "up" | "gaveUp" | "lowering"

let monitors: Layout = "one"
let changes = 0
let placedFor: Layout = "one"
let marks: Marks = "none"
let heard = false
let placements = 0
let worker: Worker = "none"
let caller: Caller = "idle"
let raises = 0
let toldGone = false

export function raise() {
  if (caller !== "idle" || worker !== "none" || raises >= 2) return
  raises++
  toldGone = false
  placements = 0
  heard = false
  caller = "waiting"
  worker = "reading"
}

export function displaysChange() {
  if (changes >= 3) return
  changes++
  monitors = monitors === "one" ? "two" : "one"
  if (marks !== "none") heard = true
}

/** @fair */
export function read() {
  if (worker !== "reading") return
  placedFor = monitors
  worker = "creating"
}

/** @fair */
export function create() {
  if (worker !== "creating") return
  marks = "hidden"
  worker = "checking"
}

/** @fair */
export function recheck() {
  if (worker !== "checking") return
  if (monitors === placedFor) {
    marks = "shown"
    worker = "answering"
    return
  }
  marks = "none"
  placements++
  placedFor = monitors
  worker = placements < 3 ? "creating" : "goingDown"
}

/** The rendezvous: the answer lands only while the caller still waits. @fair */
export function answer() {
  if (worker !== "answering") return
  if (caller === "waiting") {
    caller = "up"
    worker = "following"
  } else {
    worker = "goingDown"
  }
}

export function giveUp() {
  if (caller !== "waiting") return
  caller = "gaveUp"
}

/** @fair */
export function follow() {
  if (worker !== "following" || !heard) return
  heard = false
  placedFor = monitors
}

export function lose() {
  if (worker !== "following" || !heard) return
  worker = "goingDown"
}

export function lower() {
  if (caller !== "up") return
  caller = "lowering"
  if (worker === "following") worker = "goingDown"
}

/** @fair */
export function takeDown() {
  if (worker !== "goingDown") return
  marks = "none"
  worker = "ended"
}

/** The caller hears that the thread has ended. @fair */
export function lowered() {
  if (caller !== "lowering" || worker !== "ended") return
  toldGone = true
  caller = "idle"
  worker = "none"
}

export const followedMarksMatchTheMonitors = () => worker !== "following" || heard || placedFor === monitors

export const loweredMarksAreGone = () => !toldGone || marks === "none"

export const anAbandonedSurfaceIsNeverKept = () => caller !== "gaveUp" || worker !== "following"

export const anEndedThreadLeavesNoMark = () => worker !== "ended" || marks === "none"
