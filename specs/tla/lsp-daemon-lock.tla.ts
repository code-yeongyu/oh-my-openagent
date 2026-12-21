// #17503. A single mutation guard covers stale reaping and publication.
const GUARDED_PROTOCOL = true
let lock: "absent" | "B" | "C" = "absent"
let guard = false
let snapshotB = false
let tombstoneB = false
let bBelieves = false
let cBelieves = false

export function acquireMutationGuard() {
  if (guard) return
  guard = true
}

export function bPublishes() {
  if (guard || lock !== "absent") return
  lock = "B"
  bBelieves = true
}

export function xSnapshotsDeadB() {
  if (lock !== "B" || !bBelieves) return
  snapshotB = true
}

export function xReapsB() {
  if (!snapshotB || lock !== "B") return
  if (GUARDED_PROTOCOL ? !guard : guard) return
  lock = "absent"
  tombstoneB = true
  // B still believes it owns the lock while the reaper verifies its tombstone.
}

export function cPublishesDuringTombstone() {
  if (guard || !tombstoneB || lock !== "absent") return
  lock = "C"
  cBelieves = true
}

export function xVerifiesAndFinishes() {
  if (!tombstoneB) return
  if (lock === "C") return
  tombstoneB = false
  lock = "B"
}

export function releaseMutationGuard() {
  if (!guard || tombstoneB) return
  guard = false
}

export const atMostOneDaemonOwner = () => !(bBelieves && cBelieves)
export const publishedPathMatchesOwner = () => lock !== "B" || bBelieves
export const guardDoesNotLoseLiveOwner = () => !guard || !cBelieves
