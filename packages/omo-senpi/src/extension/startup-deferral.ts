// The two primitives that keep work off the startup critical path.
//
// senpi bills the extension in two phases a user waits through before the first prompt: the
// `<plugin>/extensions/omo.js factory` row (every component's `register`) and the
// `interactiveMode.init` row (the session-binding step that dispatches `session_start` to every
// extension). Registration itself - tools, commands, flags, hooks - MUST stay in the first phase:
// the engine's tool and command tables have to be complete before the first prompt. Everything a
// component builds AROUND that registration does not.
//
// - `createLazyValue` defers CONSTRUCTION to first use: the machinery behind a feature is built the
//   first time the feature is actually exercised, so a session that never touches it never pays.
// - `createStartupDeferral` defers WORK that must still happen, but not before the first paint: it
//   is handed to components through `ComponentContext.deferStartupWork` and retired on
//   `session_shutdown`, so a session that ends before the tick never runs a half-session's work.
//
// `deferUntilAfterFirstPaint` is the call site helper: a context without the seam (isolated
// component unit tests, older hosts) runs the work inline, which is exactly today's behaviour.

export interface LazyValue<T> {
  /** Constructs on the first call, then hands back the same value. */
  get(): T
  /** Whether `get()` has ever run - the seam a deferral regression test asserts on. */
  readonly constructed: boolean
}

export function createLazyValue<T>(construct: () => T): LazyValue<T> {
  // The holder box (not the value) records construction, so a factory returning `undefined` is
  // still constructed exactly once.
  let holder: { readonly value: T } | undefined
  return {
    get(): T {
      holder ??= { value: construct() }
      return holder.value
    },
    get constructed(): boolean {
      return holder !== undefined
    },
  }
}

export type StartupWork = () => void | Promise<void>

/** Schedules `run` off the current call stack and returns its cancel. */
export type StartupWorkScheduler = (run: () => void) => () => void

export interface StartupDeferral {
  /** Queues `work` for the next tick. A retired deferral silently refuses. */
  defer(label: string, work: StartupWork): void
  /** Cancels every pending tick and refuses later ones (compose calls this on session_shutdown). */
  retire(): void
}

export interface StartupDeferralOptions {
  readonly schedule?: StartupWorkScheduler
  readonly onError?: (label: string, error: unknown) => void
}

// A macrotask, NOT an unref'd one: the deferred work still has to happen in a session that exits
// right after startup (telemetry for a one-shot `-p` run), so the handle keeps the loop alive for
// the one tick it takes. Retirement, not unref, is what stops post-shutdown work.
//
// `setTimeout(..., 0)` is NOT enough on its own: `session_start` is dispatched from inside the
// engine's `interactiveMode.init`, and that phase awaits I/O, so a zero-delay macrotask fires while
// init is still running and stays billed to it - measured as a 0 ms improvement where a scheduler
// that never fired saved 34 ms. `createFirstRequestScheduler` is what production uses.
const scheduleOnNextTick: StartupWorkScheduler = (run) => {
  const timer = setTimeout(run, 0)
  return () => clearTimeout(timer)
}

// before_provider_request is the last event before the answer; it runs before the HTTP request is created, so the
// gate opens one macrotask later. after_provider_response would wait for the answer. One quiet backstop plus one
// hard ceiling keep submitted inputs from holding the gate shut.
const FIRST_REQUEST_EDGE = "before_provider_request" as const

// Quiet wait for a session in which nobody submitted anything: comfortably past the measured interactiveMode.init
// window (66-100 ms warm, 270-450 ms cold on the profiling host) while still early enough that a session that paints
// and then sits idle runs the work it would otherwise lose.
const FIRST_PAINT_BACKSTOP_MS = 750

// Hard ceiling from the first queued work: an `input` edge only restarts the quiet wait, so a stream of submitted
// inputs with no request leaving must still open the gate within this bound.
const FIRST_REQUEST_MAX_WAIT_MS = 5_000

/**
 * Where this extension generation runs: a fused session (loop and tools in one process, today's only placement)
 * or the hand of a split session, which executes tools and has no loop, no TUI and so no first paint.
 */
export type ExtensionPlacement = "fused" | "hand"

export interface FirstRequestSchedulerOptions {
  readonly on: (
    event: string,
    handler: (payload?: unknown) => void,
    options?: { previewSafe?: boolean; runs?: "brain" },
  ) => void
  readonly backstopMs?: number
  readonly maxWaitMs?: number
  readonly placement?: ExtensionPlacement
}

interface Waiting {
  readonly run: () => void
}

/**
 * Runs queued work after the first provider request has left (or on a quiet backstop, or the hard ceiling).
 * `before_provider_request` is followed by a next-macrotask hand-off so the request is not held behind the
 * deferred modules; the gate opens once and later work is scheduled on the next tick. `input` only restarts
 * the quiet wait, bounded by `FIRST_REQUEST_MAX_WAIT_MS`.
 */
export function createFirstRequestScheduler(options: FirstRequestSchedulerOptions): StartupWorkScheduler {
  // A hand never paints and has no loop to answer: waiting for an edge it cannot see would only hold the work.
  if (options.placement === "hand") return scheduleOnNextTick
  const backstopMs = options.backstopMs ?? FIRST_PAINT_BACKSTOP_MS
  const maxWaitMs = options.maxWaitMs ?? FIRST_REQUEST_MAX_WAIT_MS
  const waiting = new Set<Waiting>()
  let opened = false
  let quietTimer: ReturnType<typeof setTimeout> | undefined
  let hardTimer: ReturnType<typeof setTimeout> | undefined
  let requestTimer: ReturnType<typeof setTimeout> | undefined

  const clearTimers = (): void => {
    if (quietTimer !== undefined) clearTimeout(quietTimer)
    if (hardTimer !== undefined) clearTimeout(hardTimer)
    if (requestTimer !== undefined) clearTimeout(requestTimer)
    quietTimer = undefined
    hardTimer = undefined
    requestTimer = undefined
  }

  // The single owner of opening: every edge and timer funnels here, clearing all timers and running each queued item
  // exactly once. Later work then takes `scheduleOnNextTick`.
  const open = (): void => {
    if (opened) return
    opened = true
    clearTimers()
    const pending = [...waiting]
    waiting.clear()
    for (const entry of pending) entry.run()
  }

  // A submitted input restarts the quiet wait instead of opening the gate; the hard ceiling is armed once and never
  // restarted by input, so repeated inputs cannot hold the gate shut past `maxWaitMs`.
  const armQuietWait = (): void => {
    if (opened || waiting.size === 0) return
    if (quietTimer !== undefined) clearTimeout(quietTimer)
    quietTimer = setTimeout(open, backstopMs)
  }

  const armHardLimit = (): void => {
    if (opened || waiting.size === 0 || hardTimer !== undefined) return
    hardTimer = setTimeout(open, maxWaitMs)
  }

  // `before_provider_request` runs inside the provider call's payload hook, before the HTTP request is issued. Hand
  // the open to the next macrotask so the engine's await continuation can create the request first.
  const requestLeft = (): void => {
    if (opened || requestTimer !== undefined) return
    requestTimer = setTimeout(() => {
      requestTimer = undefined
      open()
    }, 0)
  }

  // The edges are loop events: declared for the brain, so the hand's generation of a split session never registers them.
  options.on(FIRST_REQUEST_EDGE, requestLeft, { runs: "brain" })
  options.on("input", armQuietWait, { runs: "brain" })

  return (run) => {
    if (opened) return scheduleOnNextTick(run)
    const entry: Waiting = { run }
    waiting.add(entry)
    if (waiting.size === 1) {
      armQuietWait()
      armHardLimit()
    }
    return () => {
      waiting.delete(entry)
      if (waiting.size === 0 && !opened) clearTimers()
    }
  }
}

export function createStartupDeferral(options: StartupDeferralOptions = {}): StartupDeferral {
  const schedule = options.schedule ?? scheduleOnNextTick
  const pending = new Set<() => void>()
  let retired = false

  const report = (label: string, error: unknown): void => {
    options.onError?.(label, error)
  }

  return {
    defer(label: string, work: StartupWork): void {
      if (retired) return
      let cancel: (() => void) | undefined
      const run = (): void => {
        if (cancel !== undefined) pending.delete(cancel)
        if (retired) return
        try {
          const result = work()
          if (result instanceof Promise) {
            void result.catch((error: unknown) => report(label, error))
          }
        } catch (error) {
          report(label, error)
        }
      }
      cancel = schedule(run)
      pending.add(cancel)
    },
    retire(): void {
      retired = true
      for (const cancel of pending) cancel()
      pending.clear()
    },
  }
}

/** The seam as components see it; `ComponentContext` satisfies it structurally. */
export interface StartupDeferralHost {
  readonly deferStartupWork?: (label: string, work: StartupWork) => void
}

export function deferUntilAfterFirstPaint(host: StartupDeferralHost, label: string, work: StartupWork): void {
  if (host.deferStartupWork !== undefined) {
    host.deferStartupWork(label, work)
    return
  }
  void work()
}
