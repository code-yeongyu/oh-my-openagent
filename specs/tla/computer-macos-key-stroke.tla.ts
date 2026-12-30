// One background key stroke of the macOS backend. The engine borrows the keyboard of another
// application for one window while the user works; the user and that application may move focus
// between any two steps. Reading the focus and posting the key it allows is one step here: the
// system offers nothing closer, so a move between the two is outside this model. While the window is
// primed the engine reads at least every 120 ms, so a user who clicked is still there at the next read.
type Phase = "idle" | "recorded" | "moved" | "stroke" | "ending" | "done"
type Key = "sibling" | "target" | "third"
type OwnWindow = "original" | "other"
type Front = "own" | "app" | "elsewhere"
type Report = "none" | "restored" | "moved_on" | "failed"

let phase: Phase = "idle"
let key: Key = "sibling"
let front: Front = "own"
let appWasFront = false
let userActive = false
// The application's front-most window, now and as the priming began. A click raises the window it hits; the
// engine never raises.
let top: Key = "sibling"
let topBefore: Key = "sibling"
// The user pressed a mouse button since the priming began, in any application.
let clicked = false
let justClicked = false
// The user's application has a focused element; an Electron one loses it to the focus record.
let ownFocus = true
let ownKey: OwnWindow = "original"
let held = false
// A key is down in the target window after its release was withheld or not posted.
let owed = false
let presses = 0
let tries = 0

// What happened, for the invariants only: no step reads these.
let primings = 0
let handBacks = 0
let userPicked = false
let pickedOther = false
let strayKey = false
let tookFromUser = false
let overwroteUser = false
let keptForNobody = false
let calledBack = false
let pressedOnOwed = false
let stopStuck = false
let report: Report = "none"

// The checker has one initial state, so the other start is a step before the stroke: the target window is on top
// already, though another window is key. Its application may be in front or not.
export function targetIsOnTop() {
  if (phase !== "idle" || userActive) return
  top = "target"
}

export function userClicks(window: Key) {
  if (phase === "done") return
  front = "app"
  userActive = true
  key = window
  top = window
  clicked = true
  userPicked = phase !== "idle"
  justClicked = phase === "recorded" || phase === "moved"
}

// The user switches windows in their own application. The new window has no focused element.
export function userPicksOtherWindow() {
  if (phase !== "stroke" || front !== "own") return
  ownKey = "other"
  ownFocus = false
  pickedOther = true
}

export function userTypes() {
  if (phase === "done" || front !== "app") return
  userActive = true
}

export function userPauses() {
  if (phase === "done" || justClicked) return
  userActive = false
}

export function userLeaves(byClick: boolean) {
  if (phase === "done" || justClicked) return
  front = "elsewhere"
  userActive = false
  clicked = clicked || byClick
  // A pick that raised nothing shows only while its application is in front.
  if (topBefore === "target") userPicked = false
}

export function appMovesFocus(window: Key) {
  if (phase !== "stroke" || window === "target") return
  key = window
}

export function focusRecord(electron: boolean) {
  if (phase !== "idle" || key === "target") return
  if (front === "app" && userActive) {
    phase = "done"
    return
  }
  primings = primings + 1
  appWasFront = front === "app"
  topBefore = top
  clicked = false
  if (front === "own" && electron) ownFocus = false
  phase = "recorded"
}

export function keyWindowRecords(works: boolean) {
  if (phase !== "recorded") return
  justClicked = false
  if (front === "app" && userActive) {
    phase = "ending"
    return
  }
  tookFromUser = tookFromUser || (front === "app" && userActive)
  if (works) key = "target"
  tries = tries + 1
  phase = "moved"
}

export function confirm() {
  if (phase !== "moved") return
  justClicked = false
  if (front === "app" && userActive) phase = "ending"
  else if (key === "target") phase = "stroke"
  else phase = tries < 2 ? "recorded" : "ending"
}

export function press(works: boolean) {
  if (phase !== "stroke" || held || presses === 2) return
  const busy = front === "app" && userActive
  const elsewhere = key !== "target"
  if (busy || elsewhere) {
    held = false
    phase = "ending"
    return
  }
  // What the window is owed goes first. A release that does not go out refuses the press.
  if (owed) owed = !works
  if (owed) {
    phase = "ending"
    return
  }
  strayKey = strayKey || key !== "target"
  tookFromUser = tookFromUser || (front === "app" && userActive)
  pressedOnOwed = pressedOnOwed || owed
  presses = presses + 1
  held = true
}

// A release whose window lost the keyboard is withheld. The stroke goes on: another key of the chord is still down.
export function release() {
  if (phase !== "stroke" || !held) return
  const posts = key === "target"
  strayKey = strayKey || (posts && key !== "target")
  owed = owed || !posts
  held = false
}

/** @fair */
export function finish() {
  if (phase !== "stroke") return
  const posts = held && key === "target"
  strayKey = strayKey || (posts && key !== "target")
  owed = owed || (held && !posts)
  held = false
  phase = "ending"
}

// A stop, which a dropped route is too. Its release goes wherever the focus is, as a real keyboard's does: only a
// post that fails leaves the key down.
export function stop(works: boolean) {
  if (phase !== "stroke" && phase !== "done") return
  const posts = works
  owed = (held || owed) && !posts
  held = false
  stopStuck = stopStuck || (works && owed)
  if (phase === "stroke") phase = "ending"
}

/** @fair */
export function handBack(works: boolean) {
  if (phase !== "ending") return
  const raised = top === "target" && topBefore !== "target"
  const picked = clicked && front === "app"
  const taken = (front === "app" && !appWasFront) || raised || picked
  const ours = key === "target" && !taken
  let app: Report = taken || key === "third" ? "moved_on" : "restored"
  if (ours && !works) app = "failed"
  overwroteUser = overwroteUser || (ours && userPicked)
  keptForNobody = keptForNobody || (taken && front !== "app" && !raised)
  if (ours && works) key = "sibling"

  const lost = !ownFocus
  const rekey = lost && front === "own" && ownKey === "original"
  calledBack = calledBack || (rekey && front !== "own")
  if (rekey && works) {
    ownKey = "original"
    ownFocus = true
  }
  if (app === "failed" || (rekey && !works)) report = "failed"
  else if (app === "moved_on" || (lost && !rekey)) report = "moved_on"
  else report = "restored"
  handBacks = handBacks + 1
  phase = "done"
}

export const keysReachOnlyTheTarget = () => !strayKey
export const theUsersKeyboardIsNotTaken = () => !tookFromUser
export const theWindowTheUserPickedStays = () => !overwroteUser
export const theWindowPickedInTheUsersOwnAppStaysKey = () => !pickedOther || ownKey === "other"
export const aClickElsewhereGivesTheWindowBack = () => !keptForNobody
export const aUserWhoLeftIsNotCalledBack = () => !calledBack
export const primedOnce = () => primings <= 1
export const everyPrimingIsHandedBackOnce = () => phase !== "done" || handBacks === primings
export const noPressMeetsAnOwedRelease = () => !pressedOnOwed
export const aStopThatPostsLeavesNothingDown = () => !stopStuck
export const nothingStaysHeld = () => phase !== "done" || !held
export const restoredIsTrue = () => report !== "restored" || (key === "sibling" && ownFocus)
