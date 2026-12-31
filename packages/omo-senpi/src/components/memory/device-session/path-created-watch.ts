// Wakes a deferred sync start when the memory repository's first commit lands (#13702). The repository, its `.git` and
// the HEAD reflog do not exist while sync waits for them, so the watch sits on the nearest directory that does and moves
// one level down each time the next one appears. Nothing here is a timer: the runner's backoff stays the fallback.

import { existsSync, watch } from "@oh-my-opencode/memory-core/fs"
import { dirname } from "node:path"

type FSWatcher = ReturnType<typeof watch>
export type WatchDirectory = (
  path: string,
  options: { readonly persistent: boolean },
  listener: () => void,
) => FSWatcher

function nearestExisting(path: string): string {
  let dir = dirname(path)
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
  return dir
}

/**
 * Calls `onCreated` once when `target` exists, whether it was already there when the watch was armed or came into
 * existence while it was being armed, and answers the stop. After arming a watch the state is looked at again and
 * acted on, so an appearance between checks or at a watch error still reaches `onCreated`. A watch that cannot be
 * kept reports through `onError`; the caller's retry timer stays the fallback.
 */
export function watchPathCreated(
  target: string,
  onCreated: () => void,
  watchDirectory: WatchDirectory = watch,
  onError?: (error: unknown) => void,
): () => void {
  let watcher: FSWatcher | null = null
  let stopped = false
  const stop = (): void => {
    stopped = true
    watcher?.close()
    watcher = null
  }
  const created = (): void => {
    stop()
    onCreated()
  }
  const arm = (): void => {
    if (stopped) return
    if (existsSync(target)) {
      created()
      return
    }
    const dir = nearestExisting(target)
    const previous = watcher
    watcher = null
    previous?.close()
    let next: FSWatcher
    try {
      next = watchDirectory(dir, { persistent: false }, arm)
    } catch (error) {
      if (stopped) return
      if (existsSync(target)) created()
      else onError?.(error)
      return
    }
    if (stopped) {
      next.close()
      return
    }
    watcher = next
    next.on("error", (error) => {
      if (stopped || watcher !== next) return
      watcher = null
      next.close()
      if (existsSync(target)) created()
      else onError?.(error)
    })
    // A level or the target created while the watch was being armed would otherwise go unseen.
    if (existsSync(target) || nearestExisting(target) !== dir) arm()
  }
  arm()
  return stop
}
