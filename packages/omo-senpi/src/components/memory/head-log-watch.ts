import { existsSync, watch } from "@oh-my-opencode/memory-core/fs"
import { dirname, join } from "node:path"

import { watchPathCreated } from "./device-session/path-created-watch"

type FSWatcher = ReturnType<typeof watch>
export type WatchFile = (
  path: string,
  options: { readonly persistent: boolean },
  listener: (eventType?: string) => void,
) => FSWatcher
export type WatchCreated = (target: string, onCreated: () => void, onError: (error: unknown) => void) => () => void

// A HEAD that keeps vanishing and reappearing while its watch is armed must not recurse without bound.
const MAX_REARMS_WITHOUT_EVENT = 6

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
  watchCreated: WatchCreated = (target, onCreated, onError) =>
    watchPathCreated(target, onCreated, watch, onError, { fireIfPresent: true }),
): () => void {
  const headLogPath = join(gitDir, "logs", "HEAD")
  let stopped = false
  let directWatcher: FSWatcher | null = null
  let stopCreatedWatch: (() => void) | null = null
  // A direct watch failed while the reflog exists and its replacement has not delivered an event yet.
  let recovering = false
  let rearmsWithoutEvent = 0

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
  const cannotWatch = (error: unknown): void => {
    warn(
      `memory sync: cannot watch ${headLogPath} for local commits (${String(error)}); local edits sync on the next stream event or restart`,
    )
  }
  const tryRearm = (): boolean => {
    rearmsWithoutEvent += 1
    if (rearmsWithoutEvent <= MAX_REARMS_WITHOUT_EVENT) return true
    warn(
      `memory sync: cannot watch ${headLogPath} for local commits (the HEAD reflog kept changing while its watch was armed); local edits sync on the next stream event or restart`,
    )
    stop()
    return false
  }

  const armWaitingForCreation = (): boolean => {
    if (stopped) return false
    // Only wait for reflog creation when the repo or its .git directory exists; an invalid path
    // (such as "/nonexistent/.git") still warns immediately instead of silently watching "/".
    if (!existsSync(gitDir) && !existsSync(dirname(gitDir))) return false
    if (!tryRearm()) return false
    closeDirect()
    closeCreated()
    let created = false
    const stopCreated = watchCreated(
      headLogPath,
      () => {
        created = true
        if (stopped) return
        stopCreatedWatch = null
        armDirect("created")
      },
      (error) => {
        if (stopped) return
        cannotWatch(error)
      },
    )
    if (!created && !stopped) {
      stopCreatedWatch = stopCreated
      // After arming the creation watch, look at the state again and act on what we find.
      if (existsSync(headLogPath)) {
        closeCreated()
        armDirect("created")
      }
    }
    return true
  }

  const armDirect = (reason: "initial" | "created" | "rearm"): void => {
    if (stopped) return
    if (!tryRearm()) return
    closeDirect()
    closeCreated()
    let watcher: FSWatcher
    try {
      watcher = watchFile(headLogPath, { persistent: false }, (eventType) => {
        if (stopped) return
        rearmsWithoutEvent = 0
        recovering = false
        onChange()
        if (stopped) return
        // `git reflog expire` replaces logs/HEAD atomically via rename; look at the state and
        // re-arm so later commits do not watch an unlinked inode.
        if (eventType === "rename") arm(true)
      })
    } catch (error) {
      if (stopped) return
      // A direct watch could not be armed: look at the state again and act on what is there.
      if (!existsSync(headLogPath)) {
        recovering = false
        if (!armWaitingForCreation() && !stopped) cannotWatch(error)
        return
      }
      if (!recovering) {
        recovering = true
        armDirect(reason === "created" ? "created" : "rearm")
        return
      }
      recovering = false
      cannotWatch(error)
      if (!stopped && reason === "created") onChange()
      return
    }
    if (stopped) {
      watcher.close()
      return
    }
    directWatcher = watcher
    watcher.on("error", (error) => {
      if (stopped || directWatcher !== watcher) return
      closeDirect()
      // The direct watch stopped: look at the state again and act on what is there.
      if (existsSync(headLogPath)) {
        if (!recovering) {
          recovering = true
          armDirect("rearm")
          return
        }
        recovering = false
        cannotWatch(error)
        return
      }
      recovering = false
      if (!armWaitingForCreation() && !stopped) cannotWatch(error)
    })
    // After arming the direct watch, look at the state again: a reflog that vanished while
    // arming is awaited again instead of watching an unlinked inode.
    if (!existsSync(headLogPath)) {
      closeDirect()
      recovering = false
      if (!armWaitingForCreation() && !stopped)
        cannotWatch(new Error("the HEAD reflog disappeared while its watch was armed"))
      return
    }
    if (reason !== "initial") onChange()
  }

  const arm = (appeared = false): void => {
    if (stopped) return
    if (!existsSync(headLogPath) && armWaitingForCreation()) return
    armDirect(appeared ? "rearm" : "initial")
  }

  arm()
  return stop
}
