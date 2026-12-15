import { observeWindowsExit, readParentPids, readProcessStartTime } from "../../platform/native-process"

// Windows leaves the creator PID on an orphan. The same PID may already
// name another process, so prove every edge before accepting its subtree.
export function parkDescendants(
  root: number,
  born: bigint,
  parents: ReadonlyMap<number, number>,
  start: (pid: number) => bigint | null,
  confirm: () => ReadonlyMap<number, number> | null,
  exited?: bigint,
): Map<number, bigint> {
  const candidates = new Map<number, bigint>()
  const pending = [{ pid: root, stamp: born }]
  for (const parent of pending) {
    for (const [pid, ppid] of parents) {
      if (ppid !== parent.pid || pid === root || pid === process.pid || pid <= 0 || candidates.has(pid)) continue
      const stamp = start(pid)
      if (stamp === null || stamp < parent.stamp) continue
      if (parent.pid === root && exited !== undefined && stamp > exited) continue
      candidates.set(pid, stamp)
      pending.push({ pid, stamp })
    }
  }
  const descendants = new Map<number, bigint>()
  if (!candidates.size) return descendants
  // A PID might have changed hands between the snapshot and the first
  // stamp read. Revalidate each link, in parent order, around a second
  // snapshot. A rejected link also rejects everything below it.
  const current = confirm()
  if (!current) return descendants
  for (const [pid, stamp] of candidates) {
    const parent = parents.get(pid)
    if (parent === undefined || (parent !== root && !descendants.has(parent))) continue
    if (current.get(pid) === parent && start(pid) === stamp) descendants.set(pid, stamp)
  }
  return descendants
}

export function captureParkTree(pid: number) {
  const born = readProcessStartTime(pid)
  if (born === null) return undefined
  const before = readParentPids()
  if (!before || before.get(pid) !== process.pid) return undefined
  const owned = parkDescendants(pid, born, before, readProcessStartTime, readParentPids)
  if (readProcessStartTime(pid) !== born) return undefined
  const root = process.platform === "win32" ? observeWindowsExit(pid, born) : undefined
  return {
    close: () => root?.close(),
    survivors: () => {
      // A final writer may have started another child while handling EOF.
      // Never walk a replacement root. The initial snapshot also covers
      // descendants that have been reparented since the original exit.
      const exited = root?.afterExit()
      const after = exited ? readParentPids() : undefined
      if (after && !after.has(pid)) {
        const late = parkDescendants(pid, born, after, readProcessStartTime, readParentPids, exited)
        for (const [child, stamp] of late) {
          if (!owned.has(child)) owned.set(child, stamp)
        }
      }
      return [...owned].reverse()
    },
  }
}
