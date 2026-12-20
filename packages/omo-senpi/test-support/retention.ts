/**
 * How many of `targets` are still reachable after a full collection. A WeakRef keeps its target alive until the job
 * that created it ends, so the collection runs on a later macrotask; the caller must hold no other reference.
 */
export async function reachableAfterCollection(targets: readonly WeakRef<object>[]): Promise<number> {
  await new Promise<void>((resolve) => setImmediate(resolve))
  Bun.gc(true)
  return targets.filter((target) => target.deref() !== undefined).length
}
