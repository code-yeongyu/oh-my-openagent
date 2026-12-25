// The keys a Windows lease guard withholds, and when its hooks may go
// (crates/omo-computer-backend-win32/src/guard/report.rs). The judge of the lease puts a key into the
// set, asks the word whether it still judges, and only then withholds the press. `disarm` ends the
// word first and looks at the set afterwards. The judge of the next lease takes keys out of the same
// set. computer-win32-input-guard.tla.ts has the whole guard and takes each of these as one step.
//
// The hooks are taken out by the session's thread or the watcher's, never by the one that judges, and
// Windows may do that while a hook procedure still runs. So it can come between any two steps of a
// press, the last of which is the procedure's return (os.rs, `keyboard` and `mouse`). The thread itself
// does not end in between: the hooks run inside GetMessageW, which returns the quit message only after
// them (os.rs, `serve`).
//
// Assumed: Windows waits for the return before it asks about the next event, also for a hook that was
// taken out meanwhile.
//
// Two keys: `first` was withheld before all of this, `second` is pressed and repeated at any step.
type Press = "none" | "weighed" | "added" | "repeated" | "recorded" | "refused"

let first = false
let second = false
let ended = false
let looked = false
let hooked = true
let nextIsIn = false
let limit = false
// A drop or a lost thread closed the word: the input goes back at once, whatever is down.
let lost = false

let press: Press = "none"

// What the apps did not see go down and that is still down.
let firstIsKept = false
let secondIsKept = false
let secondIsSeen = false

export function firstGoesDown() {
  if (ended || lost || first || press !== "none") return
  first = true
  firstIsKept = true
}

// judge.rs, `weigh`. The lease lives, so the press is open.
export function secondGoesDown() {
  if (ended || lost || press !== "none" || secondIsSeen) return
  press = "weighed"
}

/** judge.rs, `put`. @fair */
export function put() {
  if (press !== "weighed") return
  press = second ? "repeated" : "added"
  second = true
}

/** judge.rs, `conclude`, with `Report::record`, one compare-and-swap. @fair */
export function record() {
  if (press !== "added" && press !== "repeated") return
  if ((!ended && !lost) || (press === "repeated" && !lost && !limit)) {
    press = "recorded"
    return
  }
  press = "refused"
  second = false
}

/** os.rs, `withholds` returns, and the hook procedure after it. @fair */
export function answer() {
  if (press !== "recorded" && press !== "refused") return
  secondIsKept = press === "recorded"
  secondIsSeen = press === "refused"
  press = "none"
}

const isEmpty = () => !first && !second

// drain.rs, `go_on`, in the hooks of the next lease.
export function firstComesUp() {
  if (!nextIsIn || !first) return
  first = false
  firstIsKept = false
}

// mod.rs, `disarm`: `Report::end`, one swap.
export function end() {
  if (ended) return
  ended = true
}

/** mod.rs, `disarm`: `Report::is_over`. @fair */
export function look() {
  if (!ended || looked) return
  looked = true
  if (isEmpty()) hooked = false
}

// mod.rs, `give_back`: the word is closed first. `let_go` in a drop, or the watcher after a loss.
export function inputGoesBack() {
  if (lost) return
  lost = true
}

/** mod.rs, `give_back`: then the hooks go. @fair */
export function hooksGoAfterALoss() {
  if (!lost || !hooked) return
  hooked = false
}

// mod.rs, `arm`.
export function nextLeaseBegins() {
  if (!looked || !hooked || nextIsIn) return
  nextIsIn = true
}

export function secondComesUp() {
  if (press !== "none" || !second || !hooked) return
  second = false
  secondIsKept = false
}

/** judge.rs, `DRAIN_WITHIN`. @fair */
export function timeIsOver() {
  if (!ended || limit) return
  limit = true
}

/** beat.rs, `wait_for_loss`, at a beat. @fair */
export function beat() {
  if (!looked || !hooked || !(limit || isEmpty())) return
  hooked = false
}

export const aWithheldKeyKeepsTheHooks = () => hooked || limit || lost || (!firstIsKept && !secondIsKept)

export const onlyItsOwnKeyIsTakenOut = () => !secondIsKept || second || press === "refused"

export const aPressThatPassedIsNotKept = () => !secondIsSeen || !second || press !== "none"

const _hooksAreOut = () => !hooked

/** @leadsTo _hooksAreOut */
export const theHooksGo = () => ended
