// Wakes a deferred sync start when the memory repository's first commit lands (#13702). The repository, its `.git` and
// the HEAD reflog do not exist while sync waits for them, so the watch sits on the nearest directory that does and moves
// one level down each time the next one appears. After each arming one bounded late state check covers an event lost in
// the instant the watch becomes active; nothing here polls, and the runner's backoff stays the fallback.

import { existsSync, statSync, watch } from "@oh-my-opencode/memory-core/fs"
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
  /** Also observe a target present at startup. */
  readonly fireIfPresent?: boolean
  /** A path is only a hint. Wake once the caller confirms the change. */
  readonly ready?: () => boolean
  /** If the first path appears too soon, follow the file that completes the write. */
  readonly nextTarget?: () => string | undefined
  /** Test seam for the one-shot late re-check; defaults to setTimeout. */
  readonly setTimeout?: (run: () => void, ms: number) => unknown
  readonly clearTimeout?: (handle: unknown) => void
}

const MAX_ARMS_WITHOUT_EVENT = 6

function nearestExisting(path: string) {
  let dir = dirname(path)
  for (;;) {
    const stat = statSync(dir, { throwIfNoEntry: false, bigint: true })
    if (stat) return { dir, key: `${stat.dev}:${stat.ino}` }
    if (dirname(dir) === dir) throw new Error(`Cannot find a directory to watch for ${path}`)
    dir = dirname(dir)
  }
}

export function watchPathCreated(
  target: string,
  onCreated: () => void,
  watchDirectory: WatchDirectory = watch,
  onError?: (error: unknown) => void,
  options: WatchPathCreatedOptions = {},
): () => void {
  let watcher: FSWatcher | null = null
  let watched: ReturnType<typeof nearestExisting> | undefined
  let pending = target
  let attempts = 0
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
    watched = undefined
  }
  const notifyIfReady = (): boolean => {
    if (!ready()) return false
    stop()
    onCreated()
    return true
  }
  const fail = (error: unknown): void => {
    if (stopped || (existsSync(pending) && notifyIfReady())) return
    stop()
    onError?.(error)
  }
  const scheduleRecheck = (): void => {
    const handle = setTimer(() => {
      recheck = undefined
      arm()
    }, WATCH_RECHECK_MS)
    if (typeof handle === "object" && handle !== null) {
      const unref = (handle as { unref?: unknown }).unref
      if (typeof unref === "function") unref.call(handle)
    }
    recheck = handle
  }
  // Every event, late check and successful arm comes back through the same observation.
  // Reuse a watch only while both its path and the directory behind it are unchanged.
  const arm = (): void => {
    while (!stopped) {
      if (existsSync(pending)) {
        if (notifyIfReady()) return
        const next = pending === target ? options.nextTarget?.() : undefined
        if (next) pending = next
        else if (watcher) return
      }
      let current: ReturnType<typeof nearestExisting>
      try {
        current = nearestExisting(pending)
      } catch (error) {
        fail(error)
        return
      }
      if (watched?.dir === current.dir && watched.key === current.key) return
      if (++attempts > MAX_ARMS_WITHOUT_EVENT) {
        fail(new Error("The directory kept changing while its watch was armed"))
        return
      }
      cancelRecheck()
      watched = current
      watcher?.close()
      watcher = null
      let next: FSWatcher
      try {
        next = watchDirectory(current.dir, { persistent: false }, () => {
          if (stopped || watched !== current || !watcher) return
          if (pending !== target) pending = options.nextTarget?.() ?? target
          attempts = 0
          cancelRecheck()
          arm()
        })
      } catch (error) {
        fail(error)
        return
      }
      watcher = next
      next.on("error", (error) => {
        if (watcher === next) fail(error)
      })
      scheduleRecheck()
    }
  }

  if (options.fireIfPresent || !existsSync(target)) arm()
  return stop
}
