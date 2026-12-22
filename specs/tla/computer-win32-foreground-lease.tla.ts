// One Windows foreground lease on a target that lives on another virtual desktop, with a user who
// can bring up a third window or move the pointer once at any step. A check of the front window and
// the activation after it are one step here; Windows offers no atomic form of the pair.
// lease.rs: enter (begin, claim, activate, arrive, late, giveBack), restore (end, release,
// pointerBack, claim, activate, arrive). input.rs: aim, press, letGo.
type Who = "origin" | "target" | "user"
type Desktop = "home" | "away"
type Phase =
  | "idle"
  | "entering"
  | "claimed"
  | "switching"
  | "givingBack"
  | "held"
  | "releasing"
  | "pointing"
  | "returning"
  | "refused"
  | "done"

let phase: Phase = "idle"
let front: Who = "origin"
let desktop: Desktop = "home"
let pointer: Who = "origin"
let down = false
let userChose = false
let userPointed = false
let draggedAway = false

export function begin() {
  if (phase !== "idle") return
  phase = "entering"
}

/** The input that does nothing but win the right to activate. @fair */
export function claim() {
  if (phase !== "entering") return
  phase = "claimed"
}

/** @fair */
export function activate() {
  if (phase !== "claimed") return
  if (front === "origin") {
    front = "target"
    phase = "switching"
  } else {
    phase = "refused"
  }
}

/** The target's desktop becomes current while its window is still in front. */
export function arrive() {
  if (phase !== "switching" || front !== "target") return
  desktop = "away"
  phase = "held"
}

/** @fair */
export function late() {
  if (phase !== "switching") return
  phase = "givingBack"
}

/** @fair */
export function giveBack() {
  if (phase !== "givingBack") return
  if (front === "target") front = "origin"
  phase = "refused"
}

export function aim() {
  if (phase !== "held" || pointer !== "origin") return
  pointer = "target"
}

export function press() {
  if (phase !== "held" || down) return
  down = true
}

export function letGo() {
  if (phase !== "held" || !down) return
  down = false
}

export function end() {
  if (phase !== "held") return
  phase = "releasing"
}

/** @fair */
export function release() {
  if (phase !== "releasing") return
  down = false
  phase = "pointing"
}

/** @fair */
export function pointerBack() {
  if (phase !== "pointing") return
  if (pointer === "target") {
    pointer = "origin"
    if (down) draggedAway = true
  }
  phase = "returning"
}

/** @fair */
export function takeBack() {
  if (phase !== "returning") return
  if (front === "target") {
    front = "origin"
    desktop = "home"
  }
  phase = "done"
}

export function userBringsUp() {
  if (userChose) return
  userChose = true
  front = "user"
}

export function userPoints() {
  if (userPointed) return
  userPointed = true
  pointer = "user"
}

export const theUsersWindowStaysInFront = () => !userChose || front === "user"

export const theUsersPointerStays = () => !userPointed || pointer === "user"

export const aRefusedEntryLeavesNothingBehind = () =>
  phase !== "refused" || (front !== "target" && desktop === "home")

export const anEndedLeaseGivesEverythingBack = () =>
  phase !== "done" ||
  (!down && pointer !== "target" && front !== "target" && (userChose || desktop === "home"))

export const nothingIsDraggedBack = () => !draggedAway
