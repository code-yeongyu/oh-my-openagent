import { existsSync, watch } from "@oh-my-opencode/memory-core/fs"
import { dirname, join } from "node:path"

import { watchPathCreated } from "./device-session/path-created-watch"

type FSWatcher = ReturnType<typeof watch>
export type WatchFile = (
  path: string,
  options: { readonly persistent: boolean },
  listener: (eventType?: string) => void,
) => FSWatcher

/**
 * Watches a memory repository's HEAD reflog for local commits. If the reflog does not exist yet
 * (for example, when `omo sync enable` created the repository in the same session, #17183),
 * arms a creation watch on the nearest existing directory under the repository and upgrades to a
 * direct reflog watch as soon as the first commit lands. Also re-arms after atomic rename
 * replacement (such as `git reflog expire`).
 */
export function watchHeadLog(
  gitDir: string,
  onChange: () => void,
  warn: (message: string) => void,
  watchFile: WatchFile = watch,
): () => void {
  const headLogPath = join(gitDir, "logs", "HEAD")
  let stopped = false
  let directWatcher: FSWatcher | null = null
  let stopCreatedWatch: (() => void) | null = null

  const closeDirect = (): void => {
    directWatcher?.close()
    directWatcher = null
  }
  const closeCreated = (): void => {
    stopCreatedWatch?.()
    stopCreatedWatch = null
  }
  const stop = (): void => {
    stopped = true
    closeDirect()
    closeCreated()
  }

  const armWaitingForCreation = (): boolean => {
    if (stopped) return false
    // Only wait for reflog creation when the repo or its .git directory exists; an invalid path
    // (such as "/nonexistent/.git") still warns immediately instead of silently watching "/".
    if (!existsSync(gitDir) && !existsSync(dirname(gitDir))) return false
    closeDirect()
    closeCreated()
    stopCreatedWatch = watchPathCreated(headLogPath, () => {
      if (stopped) return
      stopCreatedWatch = null
      onChange()
      armDirect()
    })
    return true
  }

  const armDirect = (): void => {
    if (stopped) return
    closeDirect()
    let watcher: FSWatcher
    try {
      watcher = watchFile(headLogPath, { persistent: false }, (eventType) => {
        if (stopped) return
        onChange()
        // `git reflog expire` replaces logs/HEAD atomically via rename; re-arm so later commits
        // do not watch a unlinked inode. Skip re-arming when a custom test watchFile seam is used.
        if (watchFile === watch && eventType === "rename") {
          if (existsSync(headLogPath)) armDirect()
          else armWaitingForCreation()
        }
      })
    } catch (error) {
      if (watchFile === watch && armWaitingForCreation()) return
      warn(
        `memory sync: cannot watch ${headLogPath} for local commits (${String(error)}); local edits sync on the next stream event or restart`,
      )
      return
    }
    directWatcher = watcher
    watcher.on("error", (error) => {
      if (stopped) return
      if (watchFile === watch && armWaitingForCreation()) return
      warn(`memory sync: the HEAD reflog watch stopped (${String(error)})`)
    })
  }

  if (watchFile === watch && !existsSync(headLogPath) && armWaitingForCreation()) {
    return stop
  }
  armDirect()
  return stop
}
