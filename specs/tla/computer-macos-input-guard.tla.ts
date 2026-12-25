// The macOS input guard's tap thread over at most two leases: one user key that is pressed,
// repeats and is released, Escape, and one engine key. The session may never poll (it is busy),
// and macOS may turn the tap off at any moment; neither may keep the user's input.
type Phase = "off" | "guarding" | "ended"
type Signal = "none" | "human" | "escape"

let leases = 0
let phase: Phase = "off"
let hold = false
// The time a session has to restore after an end has passed.
let open = false
let tapOn = false
let signal: Signal = "none"
let escapeSeen = false

// Whether the user's finger is down, whether an app believes it, and what the guard remembers.
let keyDown = false
let appDown = false
let withheld = false

let engineHeld = false
let engineAppDown = false
let engineWithheld = false
let engineActedAfterEnd = false

export function arm(holdPolicy: boolean) {
  if (phase !== "off" || leases === 2) return
  leases += 1
  phase = "guarding"
  hold = holdPolicy
  open = false
  tapOn = true
  signal = "none"
  escapeSeen = false
  withheld = false
  engineWithheld = false
  engineActedAfterEnd = false
}

function strike(repeat: boolean) {
  if (phase === "off" || !tapOn) {
    appDown = true
    return
  }
  if (!hold) {
    if (signal === "none") signal = "human"
    phase = "ended"
  }
  if (open) {
    appDown = true
    withheld = false
    return
  }
  if (!repeat) withheld = true
}

export function press() {
  if (keyDown) return
  keyDown = true
  strike(false)
}

export function repeat() {
  if (!keyDown) return
  strike(true)
}

export function release() {
  if (!keyDown) return
  keyDown = false
  if (phase !== "off" && tapOn && withheld) {
    withheld = false
    return
  }
  appDown = false
}

export function escape() {
  if (phase === "off" || !tapOn) return
  escapeSeen = true
  signal = "escape"
  phase = "ended"
}

/** @fair */
export function timePasses() {
  if (phase !== "ended" || open) return
  open = true
}

export function enginePress() {
  if (phase === "off" || engineHeld) return
  engineHeld = true
  if (phase === "ended" && tapOn) {
    engineWithheld = true
    return
  }
  engineAppDown = true
  if (phase === "ended" && tapOn) engineActedAfterEnd = true
}

export function engineRelease() {
  if (!engineHeld) return
  engineHeld = false
  if (phase !== "off" && tapOn && engineWithheld) {
    engineWithheld = false
    return
  }
  engineAppDown = false
}

export function systemTurnsTheTapOff() {
  if (phase === "off") return
  tapOn = false
}

// Never fair: a busy session may not poll again.
export function pollEndsTheLease() {
  if (phase === "off" || (signal === "none" && tapOn)) return
  phase = "off"
}

export const noUserKeyStaysDown = () => keyDown || !appDown

export const noEngineKeyStaysDown = () => engineHeld || !engineAppDown

export const theEngineStopsAtTheEnd = () => !engineActedAfterEnd

export const escapeOutranksAKey = () => phase === "off" || !escapeSeen || signal === "escape"

export const holdEndsOnlyOnEscape = () => phase !== "ended" || !hold || escapeSeen

const _inputFlows = () => phase === "off" || open || !tapOn

/** @leadsTo _inputFlows */
export const anEndGivesTheInputBack = () => phase === "ended"
