// One foreground lease of the macOS backend on one display. macOS changes the shown Space only by
// activating an application, and the activation lands in pieces: the application comes to the front,
// the Space of a window macOS picks slides in, a window becomes key, in any order the system likes or never. The user may
// switch applications or Spaces between any two steps. Reading the desktop and acting on that read
// is one step here: the system offers nothing closer.
type Phase = "free" | "entering" | "held" | "returning" | "refused" | "done"
type Place = "home" | "target" | "sibling" | "user"
type Front = "home" | "target" | "anchor" | "user"

let phase: Phase = "free"
let front: Front = "home"
let shown: Place = "home"
let targetIsKey = false

// What happened, for the invariants only: no step reads these.
let userChoseFront = false
let userChoseSpace = false
let sent = false
let strayInput = false
let gaveUp = false

export function userSwitchesApplication() {
  if (phase !== "entering" && phase !== "held" && phase !== "returning") return
  front = "user"
  targetIsKey = false
  userChoseFront = true
}

export function userSwitchesSpace() {
  if (phase !== "entering" && phase !== "held" && phase !== "returning") return
  shown = "user"
  userChoseSpace = true
}

/** @fair */
export function activate() {
  if (phase !== "free") return
  phase = "entering"
}

export function applicationComesForward() {
  if (phase !== "entering" || front !== "home") return
  front = "target"
}

export function spaceSlidesIn() {
  if (phase !== "entering" || front !== "target" || shown !== "home") return
  shown = "target"
}

// The application has another window elsewhere, and macOS follows that one.
export function siblingSpaceSlidesIn() {
  if (phase !== "entering" || front !== "target" || shown !== "home") return
  shown = "sibling"
}

export function windowBecomesKey() {
  if (phase !== "entering" || front !== "target") return
  targetIsKey = true
}

export function prove() {
  if (phase !== "entering") return
  if (front !== "target" || !targetIsKey) return
  if (shown !== "target") return
  phase = "held"
}

// The entry could not be proven in time: what the activation did is taken back, the rest stays.
/** @fair */
export function deadline() {
  if (phase !== "entering") return
  if (front === "target" && shown !== "user") {
    front = "home"
    shown = "home"
    targetIsKey = false
  }
  phase = "refused"
}

// The session re-reads the origin before each input and yields when the user moved.
export function input() {
  if (phase !== "held" || sent || front !== "target" || userChoseSpace) return
  strayInput = strayInput || shown !== "target" || !targetIsKey
  sent = true
}

// `direct`: the window that had the focus is on the Space to return to. Otherwise another window
// of that Space goes first.
/** @fair */
export function release(direct: boolean, works: boolean) {
  if (phase !== "held") return
  if (front !== "target" || shown === "user") {
    phase = "done"
    return
  }
  if (!works) {
    gaveUp = true
    phase = "done"
    return
  }
  targetIsKey = false
  shown = "home"
  front = direct ? "home" : "anchor"
  phase = direct ? "done" : "returning"
}

/** @fair */
export function giveBackFocus() {
  if (phase !== "returning") return
  if (front === "anchor" && shown === "home") front = "home"
  phase = "done"
}

const over = () => phase === "refused" || phase === "done"

export const inputReachesOnlyAProvenWindow = () => !strayInput
export const theUsersApplicationStays = () => !userChoseFront || front === "user"
export const theUsersSpaceStays = () => !userChoseSpace || shown === "user"
export const nothingOfTheVisitStays = () =>
  !over() || userChoseFront || userChoseSpace || gaveUp || (front === "home" && shown === "home")
/** @eventually */
export const everyVisitEnds = () => over()
