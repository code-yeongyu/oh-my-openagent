export const memoryJournalLockMutations = [
  // Old rule: any contender may take the directory guard while another holds it (no kernel mutual exclusion).
  [
    "  if (GUARD_ON_CLAIM && guard !== 0) return\n  if (GUARD_ON_CLAIM) guard = own(second)",
    "  if (false) return\n  if (GUARD_ON_CLAIM) guard = own(second)",
    "newWriterHoldsDirectoryGuard",
    "takeGuard",
  ],
  // Old ownerless reclaim rule: without the claim guard, a waiting contender unlinks a creator's empty lock and enters.
  ["const GUARD_ON_CLAIM = true", "const GUARD_ON_CLAIM = false", "reclaimNeverRemovesLiveNewLock", "reclaimUnlink"],
  // Old read-recheck-unlink rule: a confirmed stale snapshot removes a fresh live lock when reclaim is not guarded.
  [
    "const GUARD_ON_RECLAIM = true",
    "const GUARD_ON_RECLAIM = false",
    "reclaimNeverRemovesLiveNewLock",
    "reclaimUnlink",
  ],
]
