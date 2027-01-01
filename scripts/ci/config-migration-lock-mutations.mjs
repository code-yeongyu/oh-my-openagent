export const configMigrationLockMutations = [
  // The constants only steer transitions, so flipping one is a fault in the code, not in a property.
  [
    "const RELEASE_REQUIRES_GUARD = true",
    "const RELEASE_REQUIRES_GUARD = false",
    "atMostOneActiveMigrator",
    "cAcquire",
  ],
  [
    "const ACQUIRE_REQUIRES_GUARD = true",
    "const ACQUIRE_REQUIRES_GUARD = false",
    "atMostOneActiveMigrator",
    "cAcquire",
  ],
  // An unguarded removal moves whatever lock it finds and puts it back with rename(2). With B's lock moved, C's
  // acquisition already breaks atMostOneActiveMigrator, so only a removal of any lock reaches the overwrite first.
  [
    `  if (ACQUIRE_REQUIRES_GUARD) return
  if (!aHolding || !bHolding || lock !== 2 || aTombstone !== 0) return
  aTombstone = 2
  lock = 0
}

export function aRestoreTombstone() {
  if (aTombstone === 0) return
  const moved = aTombstone
  aTombstone = 0
  aHolding = false
  if (RESTORE_USES_LINK) {`,
    `  if (!aHolding || lock === 0 || aTombstone !== 0) return
  aTombstone = lock
  lock = 0
}

export function aRestoreTombstone() {
  if (aTombstone === 0) return
  const moved = aTombstone
  aTombstone = 0
  aHolding = false
  if (!RESTORE_USES_LINK) {`,
    "noLiveLockOverwritten",
    "aRestoreTombstone",
  ],
]
