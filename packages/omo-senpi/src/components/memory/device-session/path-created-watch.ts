// Wakes a deferred sync start when the memory repository's first commit lands (#13702). The repository, its `.git` and
// the HEAD reflog do not exist while sync waits for them, so the watch sits on the nearest directory that does and moves
// one level down each time the next one appears. After each arming one bounded late state check covers an event lost in
// the instant the watch becomes active; nothing here polls, and the runner's backoff stays the fallback.

import { existsSync, watch } from "@oh-my-opencode/memory-core/fs"
import { dirname } from "node:path"

type FSWatcher = ReturnType<typeof watch>
export type WatchDirectory = (
  path: string,
  options: { readonly persistent: boolean },
  listener: () => void,
) => FSWatcher

// An append in the instant after fs.watch() returned was missed 9 times in 30 (measured in sync-runner.ts); every
// later one was delivered. One re-check 50 ms after arming looks past that instant without becoming a poll.
const WATCH_RECHECK_MS = 50

export interface WatchPathCreatedOptions {
  /**
   * Fire `onCreated` for a target that already exists when the watch is first armed. Default false: the caller found no
   * target and a writer may still be finishing, so the retry timer covers it without a wake loop. head-log-watch sets
   * true because an existing HEAD reflog is good news.
   */
  readonly fireIfPresent?: boolean
  /**
   * Extra condition for a state observation (an existence check, not a delivered watch event) to wake the caller. The
   * resolver requires a real commit; head-log-watch leaves it always true.
   */
  readonly ready?: () => boolean
  /** Test seam for the one-shot late re-check; defaults to setTimeout. */
  readonly setTimeout?: (run: () => void, ms: number) => unknown
  readonly clearTimeout?: (handle: unknown) => void
}

function nearestExisting(path: string): string {
  let dir = dirname(path)
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir)
  return dir
}

// Git writes logs/HEAD before the branch ref moves. A logs/ watch does not see that later ref update, so once the
// reflog exists without a commit the watch moves up to `.git`.
function directoryToWatch(target: string, ready: () => boolean): string {
  if (existsSync(target) && !ready()) {
    const gitDir = dirname(dirname(target))
    if (existsSync(gitDir)) return gitDir
  }
  return nearestExisting(target)
}

/**
 * Calls `onCreated` once when `target` comes into existence while watched, and answers the stop. A target that already
 * exists when the watch is armed only fires when the caller asks for it (`fireIfPresent`); otherwise the caller's retry
 * timer covers it. After arming a watch the state is looked at again, and once more after a short delay if no event
 * came first, so an appearance between checks or at a watch error still reaches `onCreated`. A watch that cannot be
 * kept reports through `onError`.
 */
export function watchPathCreated(
  target: string,
  onCreated: () => void,
  watchDirectory: WatchDirectory = watch,
  onError?: (error: unknown) => void,
  options: WatchPathCreatedOptions = {},
): () => void {
  let watcher: FSWatcher | null = null
  let watchedDir: string | null = null
  let recheck: unknown
  let stopped = false
  const setTimer = options.setTimeout ?? ((run: () => void, ms: number) => setTimeout(run, ms))
  const clearTimer =
    options.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const ready = options.ready ?? (() => true)

  const cancelRecheck = (): void => {
    if (recheck === undefined) return
    clearTimer(recheck)
    recheck = undefined
  }
  const stop = (): void => {
    stopped = true
    cancelRecheck()
    watcher?.close()
    watcher = null
    watchedDir = null
  }
  const created = (): void => {
    stop()
    onCreated()
  }
  const scheduleRecheck = (dir: string): void => {
    cancelRecheck()
    const handle = setTimer(() => {
      recheck = undefined
      if (stopped) return
      if (existsSync(target)) {
        if (ready()) created()
        else arm()
        return
      }
      if (nearestExisting(target) !== dir) arm()
    }, WATCH_RECHECK_MS)
    if (typeof handle === "object" && handle !== null) {
      const unref = (handle as { unref?: unknown }).unref
      if (typeof unref === "function") unref.call(handle)
    }
    recheck = handle
  }
  const handleEvent = (): void => {
    if (stopped) return
    cancelRecheck()
    // A delivered event is a real change: wake once the caller is ready. If the reflog appeared
    // before the branch moved, keep watching until that commit lands.
    if (existsSync(target)) {
      if (ready()) created()
      else arm()
      return
    }
    arm()
  }
  const arm = (): void => {
    if (stopped) return
    if (existsSync(target) && ready()) {
      created()
      return
    }
    const dir = directoryToWatch(target, ready)
    if (watcher !== null && watchedDir === dir) return
    cancelRecheck()
    const previous = watcher
    watcher = null
    watchedDir = null
    previous?.close()
    let next: FSWatcher
    try {
      next = watchDirectory(dir, { persistent: false }, handleEvent)
    } catch (error) {
      if (stopped) return
      if (existsSync(target) && ready()) created()
      else onError?.(error)
      return
    }
    if (stopped) {
      next.close()
      return
    }
    watcher = next
    watchedDir = dir
    next.on("error", (error) => {
      if (stopped || watcher !== next) return
      watcher = null
      watchedDir = null
      cancelRecheck()
      next.close()
      if (existsSync(target) && ready()) created()
      else onError?.(error)
    })
    // After arming, look at the state again and act on what changed while it was being armed.
    if (existsSync(target)) {
      if (ready()) created()
      // A target whose caller condition is not met yet stays watched; the one late check may find it met.
    } else if (nearestExisting(target) !== dir) {
      arm()
      return
    }
    if (!stopped) scheduleRecheck(dir)
  }

  if (existsSync(target)) {
    if (ready()) {
      if (options.fireIfPresent === true) created()
      return stop
    }
    // The reflog is already there and the branch has not moved: keep watching until the commit lands.
  }
  arm()
  return stop
}
