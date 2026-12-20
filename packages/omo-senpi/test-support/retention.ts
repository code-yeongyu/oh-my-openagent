const COLLECTION_ROUNDS = 5

/**
 * How many of `targets` are still reachable after full collections. A WeakRef keeps its target alive until the job
 * that created it ends, so each collection runs on a later macrotask; the caller must hold no other reference. JSC
 * scans the stack conservatively, so a stale stack slot can keep a dead target for one collection (seen on Linux
 * runners); a bounded number of rounds clears that, while a target something really holds survives every round.
 */
export async function reachableAfterCollection(targets: readonly WeakRef<object>[]): Promise<number> {
  let reachable = targets.length
  for (let round = 0; round < COLLECTION_ROUNDS && reachable > 0; round++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    Bun.gc(true)
    reachable = targets.filter((target) => target.deref() !== undefined).length
  }
  return reachable
}
