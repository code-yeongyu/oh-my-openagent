// #17502: Models migration lock acquisition, expired takeover, guarded release, and tombstone restore.
// Flipping RELEASE_REQUIRES_GUARD = false breaks atMostOneActiveMigrator (A's late unguarded unlink deletes B's lock, allowing C).
// Flipping RESTORE_USES_LINK = false (with ACQUIRE_REQUIRES_GUARD = false) breaks noLiveLockOverwritten & atMostOneActiveMigrator
// (C acquires during tombstone window and POSIX rename(2) restore silently overwrites C's lock).
const RELEASE_REQUIRES_GUARD = true
const ACQUIRE_REQUIRES_GUARD = true
const RESTORE_USES_LINK = true

// lock: 0=absent, 1=A, 2=B, 3=C
let lock: 0 | 1 | 2 | 3 = 1
// guard: 0=free, 2=B
let guard: 0 | 2 = 0
// A's unguarded release state
let aHolding = true
let aExpired = false
let aReadSelfMatched = false
let aTombstone: 0 | 1 | 2 | 3 = 0
// B takeover state: 0=idle, 1=holdsGuard, 2=holdingLock
let bPhase: 0 | 1 | 2 = 0
let bHolding = false
let cHolding = false
let liveLockOverwritten = false

export function expireA() {
  if (!aHolding || aExpired) return
  aExpired = true
}

export function bTakeGuard() {
  if (bPhase !== 0 || !aExpired || guard !== 0) return
  guard = 2
  bPhase = 1
}

export function bCompleteTakeover() {
  if (bPhase !== 1 || guard !== 2) return
  if (lock === 1 || lock === 0) {
    lock = 2
    bHolding = true
  }
  bPhase = 2
  guard = 0
}

export function aReleaseOrBeginUnguarded() {
  if (!aHolding || aReadSelfMatched || aTombstone !== 0) return
  if (guard === 0) {
    // Guarded release: removes lock only if it still belongs to A.
    if (lock === 1) lock = 0
    aHolding = false
    return
  }
  // Guard is busy (held by B). Fixed code returns without mutating.
  if (!RELEASE_REQUIRES_GUARD && lock === 1) {
    // Old buggy fallback: read-matched A outside guard, pausing before unlink.
    aReadSelfMatched = true
  }
}

export function aCommitUnguardedUnlink() {
  if (!aReadSelfMatched) return
  aReadSelfMatched = false
  aHolding = false
  // Old non-atomic unlink deletes whatever is now at lockPath (including B's new lock!).
  lock = 0
}

export function aTombstoneMoveMismatch() {
  // Models a direct/unguarded removeIfContentsMatchSync moving B's lock aside while guard is free.
  if (ACQUIRE_REQUIRES_GUARD) return
  if (!aHolding || !bHolding || lock !== 2 || aTombstone !== 0) return
  aTombstone = 2
  lock = 0
}

export function aRestoreTombstone() {
  if (aTombstone === 0) return
  const moved = aTombstone
  aTombstone = 0
  aHolding = false
  if (RESTORE_USES_LINK) {
    // linkSync only links when path is absent; EEXIST leaves any newer live lock intact.
    if (lock === 0) lock = moved
  } else {
    // POSIX rename(2) silently overwrites any concurrent lock at path.
    if (lock !== 0) liveLockOverwritten = true
    lock = moved
  }
}

export function cAcquire() {
  if (cHolding || lock !== 0) return
  if (ACQUIRE_REQUIRES_GUARD && guard !== 0) return
  lock = 3
  cHolding = true
}

export const atMostOneActiveMigrator = () => !(bHolding && cHolding)
export const noLiveLockOverwritten = () => !liveLockOverwritten
