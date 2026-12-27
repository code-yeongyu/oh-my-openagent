// #17431: versioned-install.js updateInto, one POSIX update to a different version.
// A live foreign stage is observed, not a lock. Assume no competing writes, filesystem
// exceptions or throwing progress callbacks. Bun and launcher waits eventually settle.
type Existing = "absent" | "wrong" | "wrongMarked" | "passes" | "passesMarked"
type Phase = "start" | "install" | "probe" | "publish" | "confirm" | "done"
type Outcome =
  | "pending"
  | "no_bun"
  | "busy"
  | "install_failed"
  | "stopped_install"
  | "wrong_version"
  | "stopped_before_switch"
  | "updated"
  | "not_on_path"

let phase: Phase = "start"
let result: Outcome = "pending"
let refusal: "none" | "no_bun" | "busy" = "none"
let reusable = false
let installed = false
let staging = false
let versions: string[] = ["previous"]
let verified = false
let marked = false
let hadTarget = false
let alreadyMarked = false
let aborted = false
let stoppedAtBoundary = false
let switched = false
let launcher: "unchecked" | "target" | "other" = "unchecked"

function finish(outcome: Outcome) {
  result = outcome
  phase = "done"
}

// A stale target is set aside before staging. An existing launcher that reports
// the target can be adopted even if the previous attempt stopped before .complete.
/** @fair */
export function prepare(bun: boolean, busy: boolean, existing: Existing) {
  if (phase !== "start") return
  hadTarget = existing !== "absent"
  if (hadTarget) versions = [...versions, "target"]
  alreadyMarked = existing === "passesMarked" || existing === "wrongMarked"
  marked = alreadyMarked
  refusal = !bun ? "no_bun" : busy ? "busy" : "none"
  if (!bun) finish("no_bun")
  else if (busy) finish("busy")
  else {
    reusable = existing === "passes" || existing === "passesMarked"
    if (reusable) {
      verified = reusable
      phase = "publish"
    } else {
      versions = versions.filter((dir) => dir !== "target")
      marked = false
      staging = true
      phase = "install"
    }
  }
}

export function cancel() {
  if (phase === "start" || phase === "done") return
  aborted = true
}

// Nonzero status, a signal and a thrown run all discard the private stage.
/** @fair */
export function install(ok: boolean) {
  if (phase !== "install") return
  staging = false
  if (!ok) {
    finish(aborted ? "stopped_install" : "install_failed")
    return
  }
  installed = true
  versions = [...versions, "target"]
  phase = "probe"
}

/** @fair */
export function probe(matches: boolean) {
  if (phase !== "probe") return
  verified = matches
  if (!matches) {
    versions = versions.filter((dir) => dir !== "target")
    finish("wrong_version")
    return
  }
  phase = "publish"
}

// No await between checking the signal, writing .complete and renaming current.
/** @fair */
export function publish() {
  if (phase !== "publish") return
  stoppedAtBoundary = aborted
  if (aborted) {
    finish("stopped_before_switch")
    return
  }
  marked = true
  switched = true
  phase = "confirm"
}

// A stop in onSwitched or during the PATH probe cannot undo publication.
// If PATH has no omo, this is the updated launcher through current instead.
/** @fair */
export function confirm(matches: boolean) {
  if (phase !== "confirm") return
  launcher = matches ? "target" : "other"
  finish(matches ? "updated" : "not_on_path")
}

export const refusedWithoutStaging = () =>
  refusal === "none" ||
  (result === refusal && !staging && !switched && versions.includes("target") === hadTarget && marked === alreadyMarked)
export const adoptWithoutInstall = () => !reusable || (!staging && !installed)
export const stageLifetime = () =>
  staging === (phase === "install") && (!staging || (!versions.includes("target") && !marked))
export const installFailureClassified = () =>
  (result !== "install_failed" && result !== "stopped_install") ||
  (!versions.includes("target") && aborted === (result === "stopped_install"))
export const rejectedTargetSetAside = () => result !== "wrong_version" || (!versions.includes("target") && !switched)
export const stopKeepsTarget = () =>
  !stoppedAtBoundary ||
  (result === "stopped_before_switch" &&
    versions.includes("target") &&
    !switched &&
    marked === (reusable && alreadyMarked))
export const switchRequiresProof = () => !switched || (versions.includes("target") && verified && marked)
export const keepsRollback = () => versions.includes("previous")
export const publishedAnswer = () => phase !== "done" || switched === (result === "updated" || result === "not_on_path")
export const finalVersionDecides = () =>
  (result === "updated") === (launcher === "target") && (result === "not_on_path") === (launcher === "other")
/** @eventually */
export const settles = () => phase === "done"
