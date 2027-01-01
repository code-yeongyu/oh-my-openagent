// Computer Use cell of four input steps. Each step is sent, proven or not, and an unproven one stops the cell. The
// caller catches every error and goes on with its next step, may read the window at any time, and the engine may die
// and be replaced at any time. Models crates/omo-computer-session/src/mutate/ (cell, proof, funnel) and the latch in
// packages/omo-computer-sdk/src/cell-stop.ts.
//
// `unproven` is the truth: the last input's effect is not proven and nobody has read the window since. The two latches
// are what the engine and the host know of it. `copies` counts how often the desktop got the step at hand.

type Next = 1 | 2 | 3 | 4 | 5

let next: Next = 1
let sent = false
let copies: 0 | 1 | 2 = 0
let unknown = false

let unproven = false
let engineLatch = false
let hostLatch = false

let sentAfterUnproven = false

function advance(): void {
  sent = false
  copies = 0
  unknown = false
  if (next === 1) next = 2
  else if (next === 2) next = 3
  else if (next === 3) next = 4
  else next = 5
}

export function sendStep(): void {
  if (sent || next === 5 || engineLatch || hostLatch) return
  if (unproven) sentAfterUnproven = true
  copies = copies === 0 ? 1 : 2
  sent = true
}

/** The caller caught the error and tries its next step. Nothing goes out. */
export function refuseStep(): void {
  if (sent || next === 5) return
  if (!engineLatch && !hostLatch) return
  advance()
}

/** The control shows the value, or the page changed. */
export function verified(): void {
  if (!sent) return
  advance()
}

/** A plain click or key: reported as sent and not verified. It does not stop the cell. */
export function reportedUnverified(): void {
  if (!sent) return
  advance()
}

/** Partial, refused, a suspected noop, or a control that shows another value. */
export function stopped(): void {
  if (!sent) return
  unproven = true
  engineLatch = true
  hostLatch = false
  advance()
}

/** The read after the send proves neither the effect nor its absence. */
export function readUnknown(): void {
  if (!sent) return
  unknown = true
  unproven = true
  engineLatch = true
  advance()
}

/** The engine sent the input and died, or was killed over a cancel or a timeout, with the answer. */
export function answerLost(): void {
  if (!sent) return
  unknown = true
  unproven = true
  engineLatch = false
  hostLatch = true
  advance()
}

/** An idle engine dies. The next one knows nothing; the host still knows that the last one had stopped the cell. */
export function engineReplaced(): void {
  if (sent) return
  if (engineLatch) hostLatch = true
  engineLatch = false
}

/**
 * The engine answered a read, and the caller never got it: too large, or cancelled. The engine takes its own read for
 * the look and lets input through again, so the host refuses from here on.
 */
export function readNotDelivered(): void {
  if (sent) return
  if (engineLatch) hostLatch = true
  engineLatch = false
}

/** The caller has the read. */
export function observeWindow(): void {
  if (sent) return
  unproven = false
  engineLatch = false
  hostLatch = false
}

export function nothingIsSentAfterAnUnprovenStep(): boolean {
  return !sentAfterUnproven
}

export function anUnknownStepIsNeverSentTwice(): boolean {
  return !unknown || copies !== 2
}
