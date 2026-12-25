// One isolated child with a nonempty delta. A manager releases capacity before
// capture. A stop can win until the synchronous handoff to apply. The same
// manager can have two callers join an apply in progress. A crashed child's
// artifacts are salvaged by a new host without a live workspace handle.
let phase = "running"
let slot = true
let outcome = ""
let configured = false
let status = "running"
let accepted = false
let claim = false
let joined = 0
let parentChanged = false
let result = ""
let receipt = ""
let conflictWarning = false
let disposalFailed = false
let disposalWarning = false
let observed = ""

function finish(next: string) {
  slot = false
  outcome = next
  phase = "capture"
}

export function complete(apply: boolean) {
  if (phase !== "running") return
  configured = apply
  finish("completed")
}

export function stopChild(interrupt: boolean) {
  if (phase !== "running") return
  configured = true
  finish(interrupt ? "interrupted" : "error")
}

export function salvage() {
  if (phase !== "running") return
  configured = true
  status = "lost"
  finish("lost")
}

export function cancel() {
  if (phase === "running" || phase === "done" || status !== "running") return
  if (claim) {
    if (joined < 2) joined++
    return
  }
  accepted = true
  status = "cancelled"
}

export function capture(ok: boolean) {
  if (phase !== "capture") return
  if (!ok) {
    result = "retained"
    phase = "save"
    return
  }
  claim = configured && outcome === "completed" && status === "running"
  phase = "merge"
}

export function merge(conflicts: boolean) {
  if (phase !== "merge") return
  if (!claim) result = "retained"
  else if (conflicts) {
    result = "not-applied"
    conflictWarning = true
  } else {
    result = "applied"
    parentChanged = true
  }
  phase = outcome === "lost" ? "save" : "dispose"
}

export function mergeRejected() {
  if (phase !== "merge") return
  result = "retained"
  phase = "save"
}

export function dispose(fails: boolean) {
  if (phase !== "dispose") return
  disposalFailed = fails
  if (fails) disposalWarning = true
  phase = "save"
}

export function saveReceipt() {
  if (phase !== "save") return
  receipt = result
  phase = "publish"
}

export function publish(writeOk: boolean) {
  if (phase !== "publish") return
  if (status === "running" && writeOk) status = outcome
  // A failed terminal write settles waiters with the manager's fallback.
  observed = status === "running" ? "error" : status
  claim = false
  phase = "done"
}

export const noCancelledEdit = () => !accepted || (!parentChanged && status === "cancelled")
export const onlySuccessfulApply = () =>
  !parentChanged || (configured && outcome === "completed" && result === "applied")
export const noReplayOnSalvage = () => outcome !== "lost" || (!claim && !parentChanged)
export const receiptMatchesCheckout = () =>
  phase !== "done" || (receipt !== "" && (receipt === "applied") === parentChanged)
export const joinedSeesTerminal = () =>
  joined === 0 || (!accepted && (phase !== "done" ? claim : observed === "completed" || observed === "error"))
export const cleanupPreservesResult = () =>
  phase !== "done" || ((!disposalFailed || disposalWarning) && (receipt !== "not-applied" || conflictWarning))
export const released = () => (phase === "running" || !slot) && (phase !== "done" || !claim)
