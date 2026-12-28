import { existsSync, watch, type FSWatcher } from "@oh-my-opencode/memory-core/fs"
import { dirname } from "node:path"

export type SentinelWaitResult = "present" | "timeout"

// fs.watch can report the temporary rename source before the atomic destination is visible,
// with no later event for the destination on Linux. Recheck a bounded number of times after
// each watch event, and keep a slow backstop for a missing watcher or a lost event.
const EVENT_RECHECK_DELAY_MS = 25
const EVENT_RECHECK_LIMIT = 4
const BACKSTOP_INTERVAL_MS = 1_000

async function waitForRunState(
  directory: string,
  isReady: () => boolean,
  deadlineAt: number | (() => number | undefined),
  now: () => number,
  signal?: AbortSignal,
): Promise<SentinelWaitResult> {
  if (signal?.aborted === true) return "timeout"
  if (isReady()) return "present"
  return await new Promise<SentinelWaitResult>((resolve) => {
    let settled = false
    let watcher: FSWatcher | undefined
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    let recheckTimer: ReturnType<typeof setTimeout> | undefined
    let backstop: ReturnType<typeof setInterval> | undefined
    let armedDeadline: number | undefined
    let eventRechecks = 0

    const finish = (result: SentinelWaitResult) => {
      if (settled) return
      settled = true
      clearTimeout(deadlineTimer)
      clearTimeout(recheckTimer)
      clearInterval(backstop)
      signal?.removeEventListener("abort", onAbort)
      watcher?.close()
      watcher = undefined
      resolve(result)
    }
    const onAbort = () => finish("timeout")
    const check = () => {
      if (settled) return
      if (isReady()) {
        finish("present")
        return
      }
      const deadline = typeof deadlineAt === "number" ? deadlineAt : deadlineAt()
      if (deadline !== undefined && deadline <= now()) {
        finish("timeout")
        return
      }
      if (deadline === armedDeadline && deadlineTimer !== undefined) return
      armedDeadline = deadline
      clearTimeout(deadlineTimer)
      deadlineTimer = undefined
      if (deadline !== undefined) deadlineTimer = setTimeout(onDeadline, Math.max(0, deadline - now()))
    }
    const onDeadline = () => {
      deadlineTimer = undefined
      armedDeadline = undefined
      check()
    }
    const armEventRecheck = () => {
      if (settled || recheckTimer !== undefined) return
      eventRechecks += 1
      recheckTimer = setTimeout(() => {
        recheckTimer = undefined
        if (settled) return
        check()
        if (!settled && eventRechecks < EVENT_RECHECK_LIMIT) armEventRecheck()
      }, EVENT_RECHECK_DELAY_MS)
    }
    const onWatchEvent = () => {
      if (settled) return
      eventRechecks = 0
      check()
      if (!settled) armEventRecheck()
    }

    signal?.addEventListener("abort", onAbort, { once: true })
    try {
      watcher = watch(directory, onWatchEvent)
      watcher.once("error", () => {
        if (settled) return
        // The bounded backstop remains authoritative when fs.watch is unavailable.
        watcher?.close()
        watcher = undefined
      })
    } catch {
      // The bounded backstop remains authoritative when fs.watch is unavailable.
    }
    backstop = setInterval(check, BACKSTOP_INTERVAL_MS)
    check()
  })
}

export async function waitForRunSentinel(
  path: string,
  deadlineAt: number,
  now: () => number,
  signal?: AbortSignal,
): Promise<SentinelWaitResult> {
  // Re-check on any event in the directory. Sentinels are published through writeRunJsonAtomic
  // (write temp, rename over), and Linux inotify reports only the rename SOURCE name, so matching
  // the sentinel's own basename never fires there and the wait degrades to a pure timeout.
  return waitForRunState(dirname(path), () => existsSync(path), deadlineAt, now, signal)
}

export async function waitForRunCompletion(
  outcomePath: string,
  launchPath: string,
  isMatchingOutcome: () => boolean,
  deadlineAt: number | (() => number | undefined),
  now: () => number,
  signal?: AbortSignal,
): Promise<SentinelWaitResult> {
  return waitForRunState(
    dirname(outcomePath),
    () => existsSync(outcomePath) && !existsSync(launchPath) && isMatchingOutcome(),
    deadlineAt,
    now,
    signal,
  )
}
