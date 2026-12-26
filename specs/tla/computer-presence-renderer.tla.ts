// The macOS overlay across a session: one helper process, the mark, the lease border and the
// engine's display stills. A fault retires the helper for good, a sample enters the trace only
// when the display shows it, and a still leaves the overlay up and ships only when it excluded it.
type Renderer = "closed" | "open" | "retired"
type Still = "idle" | "taking" | "shipped" | "refused"

let renderer: Renderer = "closed"
let helperAlive = false
let markShown = false
let leaseShown = false
let leaseHeld = false
let traced = false
let tracedUnseen = false
let still: Still = "idle"
let markBeforeStill = false
let excluded = false
let overlayInStill = false

export function open(passive: boolean) {
  if (renderer !== "closed") return
  helperAlive = passive
  renderer = passive ? "open" : "retired"
}

// "drawn" is what the helper read back; false covers a missing, moved or recoloured mark.
export function draw(drawn: boolean) {
  if (renderer !== "open") return
  markShown = drawn
  if (!drawn) {
    retire()
    return
  }
  traced = true
  tracedUnseen = !markShown
}

export function show() {
  if (renderer !== "open" || leaseHeld) return
  leaseHeld = true
  leaseShown = true
}

export function hide() {
  if (renderer !== "open" || !leaseHeld) return
  leaseHeld = false
  leaseShown = false
}

// Timeout, exit, malformed or foreign reply, lost window property.
export function fault() {
  if (renderer !== "open") return
  retire()
}

function retire() {
  renderer = "retired"
  helperAlive = false
  markShown = false
  leaseShown = false
  leaseHeld = false
}

export function beginStill() {
  if (still !== "idle") return
  still = "taking"
  markBeforeStill = markShown
}

export function finishStill(excludesOverlay: boolean) {
  if (still !== "taking") return
  excluded = excludesOverlay || !helperAlive
  overlayInStill = markShown && !excluded
  still = excluded ? "shipped" : "refused"
}

export function nextStill() {
  if (still !== "shipped" && still !== "refused") return
  still = "idle"
  markBeforeStill = false
  excluded = false
  overlayInStill = false
}

export const retiredHelperIsReaped = () => renderer !== "retired" || !helperAlive
export const onlySeenSamplesAreTraced = () => !traced || !tracedUnseen
export const leaseEndKeepsTheMark = () => renderer !== "open" || !traced || markShown
export const leaseNeedsItsSurface = () => !leaseHeld || (helperAlive && leaseShown)
export const stillNeverHidesTheMark = () => still !== "taking" || !markBeforeStill || !helperAlive || markShown
export const shippedStillHoldsNoOverlay = () => still !== "shipped" || !overlayInStill
