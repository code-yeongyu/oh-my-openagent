import { AsyncLocalStorage } from "node:async_hooks"

// omo#14130: one thread tool call may send several commands to another device (a send's state probe, its admission and
// the state read after it; a read's pages). Each sizes its wait to what is left of the call's budget, so the whole call
// settles, typed, inside the 60 s a host-tool bridge (the eval kernel's) gives a tool call before dropping it untyped.
export const TOOL_CALL_BUDGET_MS = 50_000

/**
 * What a wait inside a call leaves for the read after it (review rounds 2-3). A read's own bound is 30 s (READ_WAIT_MS),
 * longer than this reserve, so a slow paged read after a long wait can still end as a typed request_timeout; a full 30 s
 * reserve would cap every wait at 20 s instead.
 */
export const READ_RESERVE_MS = 15_000

// omo#13426: the tool call's abort signal rides with its deadline, so a cancelled call leaves nothing to wait for.
type CallScope = {
  readonly deadline: number | undefined
  signal: AbortSignal | undefined
  readonly admit?: () => Promise<void>
  readonly onDispatch?: () => void
}

// The tools and their lazy thread-client sidecar can carry separate copies of this module.
const key = Symbol.for("omo.thread.call-scope")
const shared = globalThis as typeof globalThis & { [key]?: AsyncLocalStorage<CallScope> }
const scope = (shared[key] ??= new AsyncLocalStorage<CallScope>())

/**
 * Runs `call` with every remote command inside it bounded by `deadlineMs` (epoch ms) and, when `signal` is given, by
 * that signal: once it aborts, every wait left in the call is zero.
 */
export const withCallDeadline = <T>(
  deadlineMs: number,
  call: () => Promise<T>,
  signal?: AbortSignal,
  onDispatch?: () => void,
  admit?: () => Promise<void>,
): Promise<T> => scope.run({ deadline: deadlineMs, signal, onDispatch, admit }, call)

/** A nested relay receipt observes the same first write as the enclosing tool, never the start of preparation. */
export function observeCallDispatch<T>(sent: () => void, run: () => Promise<T>): Promise<T> {
  const parent = scope.getStore()
  return scope.run(
    {
      ...parent,
      deadline: parent?.deadline,
      signal: parent?.signal,
      onDispatch: () => {
        parent?.onDispatch?.()
        sent()
      },
    },
    run,
  )
}

/** Admit only once the write is ready. The final abort check and the write start share one stack. */
export async function dispatchCall<T>(write: () => Promise<T>): Promise<T> {
  const current = scope.getStore()
  if (current?.admit !== undefined) await current.admit()
  current?.onDispatch?.()
  return write()
}

// An injected port with no preparation starts its mutation on entry. Adapters that prepare their own
// transport instead call dispatchCall at the wire, including through the lazy client sidecar.
const prepares = Symbol.for("omo.thread.prepares-mutation")
export const preparesMutation = <F extends (...args: never[]) => unknown>(fn: F): F =>
  Object.assign(fn, { [prepares]: true })
export function callMutation<A extends unknown[], T>(fn: (...args: A) => Promise<T>, ...args: A): Promise<T> {
  return prepares in fn ? fn(...args) : dispatchCall(() => fn(...args))
}

/** An acknowledged open owns its remaining work and receipt, still under the original deadline. */
export function retainOpenOutcome(): void {
  const current = scope.getStore()
  if (current?.onDispatch !== undefined) current.signal = undefined
}

/** The enclosing tool call's abort signal (none outside a call, or for a call that took none). */
export const callSignal = (): AbortSignal | undefined => scope.getStore()?.signal

/** What is left of the enclosing call's budget: none once its signal aborted (no enclosing call: undefined). */
function remainingMs(now: number): number | undefined {
  const current = scope.getStore()
  if (current?.deadline === undefined) return undefined
  return current.signal?.aborted === true ? 0 : current.deadline - now
}

/** The wait a remote command may take: `bound`, cut to what is left of the enclosing call's deadline (none: `bound`). */
export function commandWaitMs(bound: number, now: number = Date.now()): number {
  const left = remainingMs(now)
  return left === undefined ? bound : Math.min(bound, left)
}

/** A wait inside a call: `requested`, cut so that `reserve` of the call's budget is left for what follows (none: as asked). */
export function waitWithinCallBudget(
  requested: number,
  reserve: number = READ_RESERVE_MS,
  now: number = Date.now(),
): number {
  const left = remainingMs(now)
  return left === undefined ? requested : Math.max(0, Math.min(requested, left - reserve))
}

/** Runs `work` outside any call's budget: a background task a call queued (a held re-send) outlives that call. */
export const outsideCallDeadline = <T>(work: () => T): T => scope.exit(work)

/** What a root call that can wait takes (design 4.4): the caller's signal and its deadline, in ms from the call. */
export type CallWaitOptions = { readonly signal?: AbortSignal; readonly deadline_ms?: number }

/** The clock a wait reads: epoch ms (the time commandWaitMs reads) and a one-shot timer that returns its cancel. */
export type WaitClock = {
  readonly now: () => number
  readonly after: (ms: number, fire: () => void) => () => void
}

export const SYSTEM_WAIT_CLOCK: WaitClock = {
  now: () => Date.now(),
  after: (ms, fire) => {
    const timer = setTimeout(fire, Math.max(0, ms))
    timer.unref?.()
    return () => clearTimeout(timer)
  },
}

/** Why a wait ended before its port call answered; `sent`: the call's write had been sent, so it may have acted. */
export type WaitLoss = {
  readonly reason: "cancelled" | "timeout"
  readonly sent: boolean
  readonly deadline_ms?: number
}

/** A port call's wait lost to the caller's signal or deadline; the port call itself may still be running. */
export class WaitLost extends Error {
  constructor(readonly loss: WaitLoss) {
    super(loss.reason === "cancelled" ? "The call was cancelled." : "The call's deadline passed.")
    this.name = "WaitLost"
  }
}

/**
 * One call's wait over its port calls (slice T1b). `read` and `write` each take one port call as an async thunk: before
 * it starts, an aborted signal or a passed deadline rejects with `WaitLost` and the thunk is never run; while it runs, the
 * signal's abort event or the deadline's timer rejects with `WaitLost` at once and the thunk's own outcome is dropped (a
 * late failure goes to `onLate`). Once a `write` has started, every later loss is `sent`. `scoped` runs the call inside
 * the deadline scope above, so every remote command in it is cut to what is left. Without options each is the thunk.
 */
export type CallWait = {
  readonly read: <T>(port: () => Promise<T>) => Promise<T>
  readonly write: <T>(port: () => Promise<T>) => Promise<T>
  readonly scoped: <T>(call: () => Promise<T>) => Promise<T>
  /** The loss that has already happened (signal aborted, deadline passed), else undefined. */
  readonly lost: () => WaitLoss | undefined
}

export function callWait(
  options: CallWaitOptions = {},
  clock: WaitClock = SYSTEM_WAIT_CLOCK,
  onLate: (error: unknown) => void = () => undefined,
): CallWait {
  const { signal, deadline_ms } = options
  const deadlineAt = deadline_ms === undefined ? undefined : clock.now() + deadline_ms
  let sent = false
  const loss = (reason: WaitLoss["reason"]): WaitLoss => ({
    reason,
    sent,
    ...(reason === "timeout" && deadline_ms !== undefined ? { deadline_ms } : {}),
  })
  const lost = (): WaitLoss | undefined => {
    if (signal?.aborted === true) return loss("cancelled")
    return deadlineAt !== undefined && clock.now() >= deadlineAt ? loss("timeout") : undefined
  }
  function waited<T>(port: () => Promise<T>, sends: boolean): Promise<T> {
    const before = lost()
    if (before !== undefined) return Promise.reject(new WaitLost(before))
    if (sends) sent = true
    if (signal === undefined && deadlineAt === undefined) return port()
    return new Promise<T>((resolve, reject) => {
      let settled = false
      let cancelTimer = (): void => undefined
      const settle = (): boolean => {
        if (settled) return false
        settled = true
        cancelTimer()
        signal?.removeEventListener("abort", onAbort)
        return true
      }
      const lose = (reason: WaitLoss["reason"]): void => {
        if (settle()) reject(new WaitLost(loss(reason)))
      }
      const onAbort = (): void => lose("cancelled")
      signal?.addEventListener("abort", onAbort, { once: true })
      if (deadlineAt !== undefined) cancelTimer = clock.after(deadlineAt - clock.now(), () => lose("timeout"))
      port().then(
        (value) => {
          if (settle()) resolve(value)
        },
        (error: unknown) => {
          if (settle()) reject(error)
          else onLate(error)
        },
      )
    })
  }
  const scoped = <T>(call: () => Promise<T>): Promise<T> => {
    if (deadlineAt === undefined) return call()
    // The scope's deadlines are system time (commandWaitMs reads Date.now()): what is left on this call's own clock is
    // carried over, so an injected clock and the remote commands' budget agree.
    const own = Date.now() + (deadlineAt - clock.now())
    // The enclosing call's signal and dispatch hooks stay; only the deadline tightens.
    const parent = scope.getStore()
    const deadline = parent?.deadline === undefined ? own : Math.min(parent.deadline, own)
    return scope.run({ ...parent, deadline, signal: parent?.signal }, call)
  }
  return { read: (port) => waited(port, false), write: (port) => waited(port, true), scoped, lost }
}

/**
 * `work`, or undefined once the enclosing call's budget runs out or its signal aborts first (no enclosing call: `work`
 * as it is).
 */
export function withinCallBudget<T>(work: Promise<T>, now: number = Date.now()): Promise<T | undefined> {
  const left = remainingMs(now)
  if (left === undefined) return work
  const signal = scope.getStore()?.signal
  return new Promise<T | undefined>((resolve, reject) => {
    const onAbort = () => settle(() => resolve(undefined))
    const timer = setTimeout(onAbort, Math.max(0, left))
    timer.unref?.()
    const settle = (done: () => void) => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", onAbort)
      done()
    }
    signal?.addEventListener("abort", onAbort, { once: true })
    work.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error)),
    )
  })
}

/**
 * `work`'s value, or undefined as soon as `signal` aborts (at once when it already has). The work itself is not stopped
 * here: its remote waits read the same signal through the call scope and end on their own; a late rejection is dropped.
 */
export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<{ readonly value: T } | undefined> {
  work.catch(() => undefined)
  if (signal.aborted) return Promise.resolve(undefined)
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(undefined)
    signal.addEventListener("abort", onAbort, { once: true })
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort)
        resolve({ value })
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort)
        reject(error)
      },
    )
  })
}
