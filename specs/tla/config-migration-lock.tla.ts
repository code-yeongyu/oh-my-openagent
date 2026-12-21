// #17502: the mutation guard serializes takeover and release. A late release never clears B.
let lock = 0 // 0 absent, 1 A, 2 B, 3 C
let guard = 0 // 0 free, 1 B owns the mutation guard
let expired = false
let aReleased = false
let bAcquired = false
let cAcquired = false

export function acquireA() {
  if (lock !== 0 || guard !== 0) return
  lock = 1
}

export function expireA() {
  if (lock !== 1) return
  expired = true
}

export function acquireBGuard() {
  if (guard !== 0 || !expired) return
  guard = 1
}

export function releaseA() {
  if (lock !== 1 || guard !== 1) return
  aReleased = true
}

export function reclaimAForB() {
  if (lock !== 1 || guard !== 1 || !aReleased) return
  lock = 2
  bAcquired = true
  guard = 0
}

export function acquireC() {
  if (lock !== 0 || guard !== 0) return
  lock = 3
  cAcquired = true
}

export const atMostOneActiveMigrator = () => !(bAcquired && cAcquired)
export const lateReleaseIsNoop = () => !aReleased || lock === 1 || lock === 2
