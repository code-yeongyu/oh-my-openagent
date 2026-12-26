// One Windows foreground lease on a target that lives on another virtual desktop
// (crates/omo-computer-backend-win32/src/foreground), with a user who can bring up a third window, move
// the pointer and type once each at any step, and a shell that changes desktops on its own.
//
// Measured on hosted Windows: an activation always moves the front, but the desktop change that should
// follow is thrown away, not queued, when it comes too soon after the last one. Entry and restore share
// one answer to that: wait until the shell has settled, hand the front back and activate once more.
//
// Measured on hosted x64 Windows with animation on: a second activation right after the hand-back got no
// desktop change either, 3 of 3 times, and one after 20 to 200 ms did, 12 of 12 times. Why is not known. The
// model says that the shell has to see the front where it is before an activation can move the desktop.
//
// The user's keys pass the guard again soon after they ended the lease. So nothing moves the front after
// any press, release or wheel turn since the attempt began, except to give a refused entry's front back.
// Typing stands for all of them, and for a guard that was lost or never in: nobody can tell then.
//
// Assumed, each with a planted fault that shows what it is good for:
// - Windows grants the front only to the process that made the last input, so a user who brings up a
//   window between the lease's check and its activation gets the activation denied (`grants`).
// - Nothing moves the pointer between the lease's read of it and the move that follows in the same call
//   (`userPoints`). Windows has no atomic form of the two, so this one is not certain.
// - The shell sees the front within the pause before the second activation (`letTheShellSee`).
// - A desktop change that was not thrown away arrives within the time the lease waits (`late`).
// Unmeasured, so allowed: that a change which an activation caused starts the settling as well.
//
// Allowed: what the user types while the front is handed back goes to the window it was handed to. The
// second activation is left out then, and that window's desktop is the one they see.
//
// Not covered: grant/origin.rs, `visit`, compares the front with the lease's own and then `go` reads it
// once more as the window to go back from. A window the user brings up between the two is taken for that
// one. Here the user has none to bring up before `begin`.
type Who = "origin" | "target" | "user"
type Desktop = "home" | "away"
type Leg = "go" | "handBack" | "giveBack" | "turnBack"
type Phase =
  | "idle"
  | "ready"
  | "claimed"
  | "checked"
  | "landing"
  | "arriving"
  | "showing"
  | "waiting"
  | "verifying"
  | "held"
  | "releasing"
  | "pointing"
  | "pointerRead"
  | "returning"
  | "refused"
  | "done"

let phase: Phase = "idle"
let entering = true
let leg: Leg = "go"
let tries = 0

let front: Who = "origin"
let desktop: Desktop = "home"
let pending: "none" | Desktop = "none"
let settling = false
// The shell saw the last change of the front.
let seen = true
let pointer: Who = "origin"
let lastInput: "engine" | "user" = "user"
let down = false
let readBack: Desktop = "home"

let userChose = false
let userPointed = false
let hasTyped = false
// Somebody went to another desktop and back during the lease.
let wasElsewhere = false
// The user stepped in since this entry or this restore began.
let disturbed = false
let typed = false
let gaveBackAgain = false
let draggedAway = false
let retriedAfterTheUser = false
// Less than FRONT_MS of the attempt is left.
let isShort = false
let outlived = false
// The window in front as the read-back tells it.
let readFront: Who = "origin"

const grants = () => lastInput === "engine"
// Not the first activation of an attempt, and not the one that gives a refused entry's front back.
const isAgain = () => leg === "handBack" || leg === "turnBack" || (leg === "go" && tries === 2)
const toward = (): Who => ((leg === "go") === entering ? "target" : "origin")

function finish() {
  if (entering) {
    phase = "refused"
    return
  }
  readBack = desktop
  readFront = front
  phase = "done"
}

/** A desktop change just before the lease, whoever made it. */
export function desktopWasChanged() {
  if (phase !== "idle") return
  settling = true
}

export function somebodyVisitsAnotherDesktop() {
  if (phase === "idle" || wasElsewhere) return
  wasElsewhere = true
  settling = true
}

// lease.rs, `go`: the window in front is read once, before anything is sent.
export function begin() {
  if (phase !== "idle") return
  phase = "ready"
  tries = 1
}

/** lease.rs, `take`: the input that does nothing but win the right to activate. @fair */
export function claim() {
  if (phase !== "ready") return
  lastInput = "engine"
  phase = "claimed"
}

/** lease.rs, `take_if`: the first `overtaken`, and the last look at the user's input. @fair */
export function checkTheFront() {
  if (phase !== "claimed") return
  if (front === "user") {
    finish()
    return
  }
  if (isAgain() && typed) {
    if (leg === "handBack") giveUp()
    else finish()
    return
  }
  if (isAgain() && typed) retriedAfterTheUser = true
  phase = "checked"
}

/** lease.rs, `take`, `desk.activate`. @fair */
export function activate() {
  if (phase !== "checked") return
  if (!grants()) {
    if (front !== "user" && leg === "handBack") giveUp()
    else if (front !== "user" && leg === "giveBack" && !gaveBackAgain) {
      gaveBackAgain = true
      phase = "ready"
    } else finish()
    return
  }
  if (leg === "go" && isShort) outlived = true
  front = toward()
  const there: Desktop = front === "target" ? "away" : "home"
  pending = settling || !seen || there === desktop ? "none" : there
  seen = false
  phase = "landing"
}

/** lease.rs, `take`, `wait_until` and the second `overtaken`. @fair */
export function seeTheFront() {
  if (phase !== "landing") return
  if (front === "user" || leg === "giveBack" || leg === "turnBack") {
    finish()
    return
  }
  if (leg === "handBack") {
    // The second activation is left out. After a restore that is the visited window in front, which
    // the read-back tells.
    if (isShort) {
      finish()
      return
    }
    leg = "go"
    phase = "showing"
    return
  }
  phase = "arriving"
}

/** @fair */
export function shellSeesTheFront() {
  if (seen) return
  seen = true
}

/** arrival.rs, `activate_again`: the pause, which the user's input ends at once. @fair */
export function letTheShellSee() {
  if (phase !== "showing" || !(seen || typed)) return
  phase = "ready"
}

/** @fair */
export function shellChangesTheDesktop() {
  if (pending === "none") return
  desktop = pending
  pending = "none"
  settling = true
  seen = true
}

/** @fair */
export function shellSettles() {
  if (!settling) return
  settling = false
}

/** lease.rs, `arrive`: it asks for the current desktop alone. @fair */
export function arrive() {
  if (phase !== "arriving" || desktop !== (entering ? "away" : "home")) return
  if (entering) phase = "verifying"
  else finish()
}

/** grant/origin.rs, `visit`: the session reads the front again before it sends anything. @fair */
export function verify() {
  if (phase !== "verifying") return
  if (front === "target") phase = "held"
  else finish()
}

/** arrival.rs, `turn_back`, for a restore; lease.rs, the end of `go`, for an entry. */
function giveUp() {
  if (entering) leg = "giveBack"
  else if (front === "origin" && !disturbed && !typed) leg = "turnBack"
  else {
    finish()
    return
  }
  phase = "ready"
}

/** lease.rs, `arrive` after its time. @fair */
export function late() {
  if (phase !== "arriving" || pending !== "none" || desktop === (entering ? "away" : "home")) return
  if (tries === 2) {
    giveUp()
    return
  }
  phase = "waiting"
}

/** arrival.rs, the shared second try: late enough for the shell, never against the user. @fair */
export function tryOnceMore() {
  if (phase !== "waiting" || settling) return
  if (disturbed || typed || isShort) {
    giveUp()
    return
  }
  if (disturbed) retriedAfterTheUser = true
  tries += 1
  leg = "handBack"
  phase = "ready"
}

/** Waiting, or handing the front back, took most of what was left of the attempt. */
export function timeRunsShort() {
  if ((leg !== "handBack" && phase !== "waiting") || isShort) return
  isShort = true
}

export function aim() {
  if (phase !== "held" || pointer !== "origin") return
  pointer = "target"
  lastInput = "engine"
}

export function press() {
  if (phase !== "held" || down) return
  down = true
  lastInput = "engine"
}

export function letGo() {
  if (phase !== "held" || !down) return
  down = false
  lastInput = "engine"
}

export function end() {
  if (phase !== "held") return
  typed = false
  phase = "releasing"
}

/** input.rs, `release`, which lease.rs, `restore`, runs first. @fair */
export function release() {
  if (phase !== "releasing") return
  down = false
  phase = "pointing"
}

/** lease.rs, `restore`: where the pointer is now. @fair */
export function readThePointer() {
  if (phase !== "pointing") return
  phase = pointer === "target" ? "pointerRead" : "returning"
}

/** lease.rs, `restore`, `move_to`. @fair */
export function movePointerBack() {
  if (phase !== "pointerRead") return
  pointer = "origin"
  lastInput = "engine"
  if (down) draggedAway = true
  phase = "returning"
}

/** lease.rs, `restore`: only a front that is still as the lease left it is taken back. @fair */
export function goHome() {
  if (phase !== "returning") return
  entering = false
  leg = "go"
  tries = 1
  disturbed = false
  isShort = false
  if (front !== "target") {
    readBack = desktop
    readFront = front
    phase = "done"
    return
  }
  phase = "ready"
}

export function userBringsUp() {
  if (userChose || phase === "idle") return
  userChose = true
  disturbed = true
  front = "user"
  lastInput = "user"
}

export function userPoints() {
  if (userPointed || phase === "pointerRead") return
  userPointed = true
  disturbed = true
  pointer = "user"
}

/** Withheld or not: the guard counts it before it answers. */
export function userTypes() {
  if (hasTyped || phase === "idle") return
  hasTyped = true
  typed = true
  lastInput = "user"
}

export const theUsersWindowStaysInFront = () => !userChose || front === "user"

export const theUsersPointerStays = () => !userPointed || pointer === "user"

export const aRefusedEntryLeavesNothingBehind = () =>
  phase !== "refused" || (front !== "target" && (userChose || desktop === "home"))

export const anEndedLeaseGivesEverythingBack = () =>
  phase !== "done" ||
  (!down &&
    pointer !== "target" &&
    (front !== "target" || readFront === "target") &&
    (desktop === "home" || readBack === "away"))

// Whoever is in front gets the user's keys, so its desktop has to be the one they see. Only a user who did
// something can end otherwise: their own window has the front then, and nothing may take it from there.
export const theWindowInFrontIsSeen = () =>
  (phase !== "done" && phase !== "refused") ||
  front === "user" ||
  (front === "target") === (desktop === "away") ||
  (front === "origin" && (typed || userPointed))

export const aLeaseTheUserLeftAloneComesHome = () =>
  phase !== "done" ||
  userChose ||
  userPointed ||
  hasTyped ||
  wasElsewhere ||
  isShort ||
  (desktop === "home" && front === "origin")

export const anEntryTheUserLeftAloneSucceeds = () =>
  phase !== "refused" || userChose || userPointed || hasTyped || wasElsewhere || isShort

export const nothingIsDraggedBack = () => !draggedAway

export const inputWaitsForTheTargetsDesktop = () => !down || desktop === "away"

export const thereIsOneRetry = () => tries < 3

export const aRetryNeverOutlivesTheAttempt = () => !outlived

export const noRetryAgainstTheUser = () => !retriedAfterTheUser
