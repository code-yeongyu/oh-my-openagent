// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` cron/scheduler_provider.py (in-process
// 60s ticker, one multiplex tick at a time) + cron/scheduler_tick.py
// (admission order, overlap skip). This daemon file is the SOLE timer
// owner for Hermes cron: feature microliths never schedule. The interval
// is injectable so tests drive ticks without real waiting; a tick still
// in flight at the next interval is skipped and counted, never queued.
// Tick failures are contained (fail-open): logged, counted, and the loop
// keeps running so one bad tick can never kill the daemon.

export const HERMES_CRON_DAEMON_INTERVAL_MS = 60_000

export interface HermesCronDaemonScheduler {
  schedule: (fn: () => void, ms: number) => unknown
  unschedule: (handle: unknown) => void
}

export const defaultHermesCronDaemonScheduler: HermesCronDaemonScheduler = {
  schedule: (fn, ms) => setInterval(fn, ms),
  unschedule: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
}

export interface HermesCronDaemonLogger {
  info?: (message: string, meta?: Record<string, unknown>) => void
  warn?: (message: string, meta?: Record<string, unknown>) => void
  error?: (message: string, meta?: Record<string, unknown>) => void
}

export interface HermesCronDaemonStats {
  ticks: number
  skippedOverlaps: number
  failures: number
  lastTickMs: number | null
  lastSuccessMs: number | null
  lastError: string | null
  inFlight: boolean
  stopped: boolean
}

export interface HermesCronDaemonHandle {
  stop(): void
  tickNow(): Promise<unknown>
  stats(): HermesCronDaemonStats
  readonly intervalMs: number
}

export interface StartHermesCronDaemonOptions {
  /** One due-scan pass, supplied by the composition root (engine tick). */
  tick: (nowMs: number) => Promise<unknown>
  intervalMs?: number
  nowMs?: () => number
  scheduler?: HermesCronDaemonScheduler
  logger?: HermesCronDaemonLogger
  /** Run one tick immediately on start; defaults to false (first fire after one interval). */
  immediate?: boolean
}

export function startHermesCronDaemon(options: StartHermesCronDaemonOptions): HermesCronDaemonHandle {
  const intervalMs = options.intervalMs ?? HERMES_CRON_DAEMON_INTERVAL_MS
  const nowFn = options.nowMs ?? (() => Date.now())
  const scheduler = options.scheduler ?? defaultHermesCronDaemonScheduler
  const logger = options.logger ?? {}
  let inFlight = false
  let stopped = false
  let ticks = 0
  let skippedOverlaps = 0
  let failures = 0
  let lastTickMs: number | null = null
  let lastSuccessMs: number | null = null
  let lastError: string | null = null

  const runTick = async (): Promise<unknown> => {
    if (stopped) return undefined
    if (inFlight) {
      skippedOverlaps += 1
      logger.warn?.("hermes-cron-daemon tick skipped: previous tick still in flight", { intervalMs })
      return undefined
    }
    inFlight = true
    const startedAt = nowFn()
    lastTickMs = startedAt
    try {
      const result = await options.tick(startedAt)
      ticks += 1
      lastSuccessMs = nowFn()
      return result
    } catch (error) {
      failures += 1
      lastError = error instanceof Error ? error.message : String(error)
      logger.error?.("hermes-cron-daemon tick failed; loop continues", { error: lastError })
      return undefined
    } finally {
      inFlight = false
    }
  }

  const handle = scheduler.schedule(() => {
    void runTick()
  }, intervalMs)

  const daemon: HermesCronDaemonHandle = {
    intervalMs,
    stop(): void {
      if (stopped) return
      stopped = true
      scheduler.unschedule(handle)
      logger.info?.("hermes-cron-daemon stopped", { ticks, skippedOverlaps, failures })
    },
    tickNow(): Promise<unknown> {
      return runTick()
    },
    stats(): HermesCronDaemonStats {
      return { ticks, skippedOverlaps, failures, lastTickMs, lastSuccessMs, lastError, inFlight, stopped }
    },
  }

  if (options.immediate === true) void runTick()
  logger.info?.("hermes-cron-daemon started", { intervalMs })
  return daemon
}
