// One background pointer (crates/omo-computer-backend-macos/src/pointer/route.rs) and one window.
// A hover aims it, a press needs a live aim on an unchanged window, and a press owes one release
// that a stop pays too. The window can change once, between any two inputs.
let aimed = false
let aimVersion = 0
let windowVersion = 0
let held = false
let presses = 0
let releases = 0
let pressedStale = false
let stopped = false
let refusing = false

export function hover() {
  if (stopped || held || aimed || presses >= 2) return
  aimed = true
  aimVersion = windowVersion
}

export function windowChanges() {
  if (windowVersion > 0) return
  windowVersion = 1
}

export function serverRefuses() {
  if (refusing) return
  refusing = true
}

export function serverRecovers() {
  if (!refusing) return
  refusing = false
}

export function press() {
  if (stopped || held || !aimed || presses >= 2) return
  if (aimVersion !== windowVersion) return
  if (refusing) return
  pressedStale = pressedStale || aimVersion !== windowVersion
  held = true
  presses = presses + 1
}

export function drag() {
  if (stopped || !held || refusing || !aimed) return
  aimed = false
}

export function lift() {
  if (stopped || !held) return
  if (refusing) return
  held = false
  releases = releases + 1
}

// Holds::release: it reports done only once the button is up.
export function stop() {
  if (stopped) return
  aimed = false
  if (held && refusing) return
  if (held) {
    held = false
    releases = releases + 1
  }
  stopped = true
}

export const neverPressesAChangedWindow = () => !pressedStale
export const everyPressOwesOneRelease = () => presses === releases + (held ? 1 : 0)
export const aStopLeavesNothingDown = () => !stopped || (!held && presses === releases)
