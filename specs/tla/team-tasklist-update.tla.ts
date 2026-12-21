// #17508. Every task status read-validate-write shares the task lock.
// A delete that acquires the lock first must make a stale update re-read deleted.
let status: "claimed" | "in_progress" | "deleted" = "claimed"
let lock: "none" | "update" | "delete" = "none"
let updatePhase: "idle" | "ready" | "done" = "idle"
let deletePhase: "idle" | "done" = "idle"
let updateSnapshot: "claimed" | "in_progress" | "deleted" | "none" = "none"
let resurrected = false

/** @fair */
export function startUpdate() {
  if (lock !== "none" || updatePhase !== "idle") return
  lock = "update"
  updateSnapshot = status
  updatePhase = "ready"
}

/** @fair */
export function writeUpdate() {
  if (lock !== "update" || updatePhase !== "ready") return
  if (updateSnapshot === "deleted") status = "deleted"
  else status = "in_progress"
  if (status === "in_progress" && deletePhase === "done") resurrected = true
  updatePhase = "done"
  lock = "none"
}

/** @fair */
export function startDelete() {
  if (lock !== "none" || deletePhase !== "idle") return
  lock = "delete"
  deletePhase = "done"
}

/** @fair */
export function writeDelete() {
  if (lock !== "delete" || deletePhase !== "done") return
  status = "deleted"
  lock = "none"
}

export const noResurrection = () => !resurrected
/** @eventually */
export const settles = () =>
  status === "deleted" && lock === "none" && (updatePhase === "done" || deletePhase === "done")
