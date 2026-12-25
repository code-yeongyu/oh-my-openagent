// The keys a Windows lease guard withholds, and when its hooks may go
// (crates/omo-computer-backend-win32/src/guard/report.rs). The judge of the lease puts a key into the
// set, asks the word whether it still judges, and only then withholds the press. `disarm` ends the
// word first and looks at the set afterwards. The judge of the next lease takes keys out of the same
// set. computer-win32-input-guard.tla.ts has the whole guard and takes each of these as one step.
//
// Two keys: `first` was withheld before all of this, `second` is pressed and repeated at any step.
type Press = "none" | "weighed" | "added" | "repeated"

let first = false
let second = false
let ended = false
let looked = false
let hooked = true
let nextIsIn = false
let limit = false

let press: Press = "none"

// What the apps did not see go down and that is still down.
let firstIsKept = false
let secondIsKept = false
let secondIsSeen = false

export function firstGoesDown() {
  if (ended || first || press !== "none") return
  first = true
  firstIsKept = true
}

// judge.rs, `weigh`. The lease lives, so the press is open.
export function secondGoesDown() {
  if (ended || press !== "none" || secondIsSeen) return
  press = "weighed"
}

/** judge.rs, `put`. @fair */
export function put() {
  if (press !== "weighed") return
  press = second ? "repeated" : "added"
  second = true
}

/** judge.rs, `conclude`, with `Report::record`, one compare-and-swap. @fair */
export function conclude() {
  if (press !== "added" && press !== "repeated") return
  const isNew = press === "added"
  press = "none"
  if (!ended) {
    secondIsKept = true
    return
  }
  if (isNew) second = false
  if (isNew) secondIsSeen = true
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

export const aWithheldKeyKeepsTheHooks = () => hooked || limit || (!firstIsKept && !secondIsKept)

export const onlyItsOwnKeyIsTakenOut = () => !secondIsKept || second

export const aPressThatPassedIsNotKept = () => !secondIsSeen || !second || press !== "none"

const _hooksAreOut = () => !hooked

/** @leadsTo _hooksAreOut */
export const theHooksGo = () => ended
