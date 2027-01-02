// Wakes a deferred sync start when the memory repository's first commit lands (#13702). The repository, its `.git` and
// the HEAD reflog do not exist while sync waits for them, so the watch sits on the nearest directory that does and moves
// one level down each time the next one appears. Nothing here is a timer: the runner's backoff stays the fallback.

import { existsSync, watch } from "@oh-my-opencode/memory-core/fs"
import { dirname } from "node:path"
import { spawnGitSync } from "@oh-my-opencode/memory-core/git/git-sync-spawn"
import { memoryGitEnvironment } from "@oh-my-opencode/memory-core/git/exc-environment"
import { repoHasCommit } from "@oh-my-opencode/memory-core/sync-engine/space"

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
 * Calls `onCreated` once when `target` comes into existence, and answers the stop. A target that already exists when the
 * watch is armed never fires: the caller asked because it found no target, so this is a writer still finishing, and the
 * retry timer covers it without a wake loop. A directory that cannot be watched leaves only that timer.
 */
export function watchPathCreated(
  target: string,
  onCreated: () => void,
  watchDirectory: WatchDirectory = watch,
): () => void {
  let watcher: FSWatcher | null = null
  let stopped = existsSync(target)
  const stop = (): void => {
    stopped = true
    watcher?.close()
    watcher = null
  }
  const arm = (): void => {
    if (stopped) return
    if (existsSync(target)) {
      // Target appeared - check if the commit exists yet
      if (repoHasCommit(target)) {
        stop()
        onCreated()
        return
      }
      // Commit doesn't exist yet - set up a bounded re-check
      const checkCommit = (): void => {
        if (stopped) return
        if (repoHasCommit(target)) {
          stop()
          onCreated()
          return
        }
        // Schedule another check after a short delay
        setTimeout(checkCommit, 1000)
      }
      checkCommit()
      return
    }
    const dir = nearestExisting(target)
    watcher?.close()
    try {
      watcher = watchDirectory(dir, { persistent: false }, arm)
    } catch {
      watcher = null
      return
    }
    watcher.on("error", () => watcher?.close())
    // A level created between the existence check and the watch would otherwise go unseen.
    if (existsSync(target) || nearestExisting(target) !== dir) arm()
  }
  arm()
  return stop
}
