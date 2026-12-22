// The macOS lease as the registered backend runs it. The session polls the guard only between calls,
// so every wait inside the backend (the overlay, the entry, the return) looks at the end of the lease
// itself. The end stays visible after the session took its signal, because the return is still due,
// and it goes with the lease it belongs to. Whatever a send left down goes up on the way out. The stop
// listener can be replaced at any time, with a press in it that nobody has read.
type Phase = "free" | "showing" | "held" | "entering" | "returning"

let phase: Phase = "free"
let leases = 0
// What the tap reported: a signal the session has not taken, and the end the waits look at.
let signal: "none" | "key" | "escape" = "none"
let end = false
let userEnded = false
let escaped = false
// Steps the running wait took after the user ended the lease.
let overdue = 0
let stopped = false
let isDown = false
// The desktop shows the target, and the lease knows that this was its own doing.
let visited = false
let recorded = false
let gaveUpForNothing = false
let pressed = false
let latched = false
let dropped = false

export function takeLease() {
  if (phase !== "free" || leases === 2 || stopped || latched) return
  phase = "showing"
  leases += 1
  userEnded = false
  escaped = false
  overdue = 0
}

export function userPressesEscape() {
  if (phase === "free" || escaped) return
  signal = "escape"
  escaped = true
  end = true
  userEnded = true
}

export function userTypes() {
  if (phase === "free" || userEnded) return
  signal = "key"
  end = true
  userEnded = true
}

// One look of the running wait: a helper or an application that does not answer yet.
export function waitOn() {
  if (phase === "free" || phase === "held") return
  if (end && overdue > 0) return
  if (userEnded) overdue += 1
}

export function overlayShows() {
  if (phase !== "showing" || end) return
  phase = "held"
}

export function overlayGivesUp() {
  if (phase !== "showing" || !end) return
  if (!userEnded) gaveUpForNothing = true
  if (signal === "escape") stopped = true
  finish()
}

export function enter() {
  if (phase !== "held" || signal !== "none") return
  phase = "entering"
}

export function arrives() {
  if (phase !== "entering") return
  // Recorded even when the user has ended the lease meanwhile.
  visited = true
  recorded = true
  if (end) return
  phase = "held"
}

export function press() {
  if (phase !== "held" || signal !== "none" || isDown) return
  isDown = true
}

export function release() {
  if (phase !== "held" || signal !== "none") return
  isDown = false
}

// The backend came back, or the session's own wait did: the signal is taken and the return starts.
/** @fair */
export function poll() {
  if ((phase !== "held" && phase !== "entering") || signal === "none") return
  if (signal === "escape") stopped = true
  signal = "none"
  isDown = false
  overdue = 0
  phase = "returning"
}

export function letGo() {
  if (phase !== "held" || signal !== "none") return
  isDown = false
  phase = "returning"
}

/** @fair */
export function returned() {
  if (phase !== "returning") return
  // What the lease does not know as its own is the user's and stays.
  if (recorded) visited = false
  recorded = false
  if (signal === "escape") stopped = true
  finish()
}

function finish() {
  phase = "free"
  signal = "none"
  end = false
}

export function userPressesStop() {
  if (pressed || latched) return
  pressed = true
}

export function readListener() {
  if (!pressed) return
  pressed = false
  latched = true
}

export function replaceListener() {
  if (pressed) latched = true
  dropped = pressed && !latched
  pressed = false
}

export const noWaitOutlivesTheLease = () => overdue < 2

export const noLeaseEndsForAnEarlierOne = () => !gaveUpForNothing && !(end && !userEnded)

export const escapeIsRemembered = () => !(phase === "free" && escaped && !stopped)

export const theDesktopComesBack = () => !(phase === "free" && visited)

export const nothingStaysDown = () => phase !== "free" || !isDown

export const noStopPressIsDropped = () => !dropped

const _over = () => phase === "free"

/** @leadsTo _over */
export const theUsersInputEndsTheLease = () => phase === "held" && userEnded
