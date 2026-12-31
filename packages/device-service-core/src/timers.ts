import type { DeadlineTimer } from "./local-api/client-connection.ts"

/**
 * The clock seam (design one-remote-module v6 section 9): `after` arms `fn` to run once after `ms` and returns its cancel,
 * `now` reads the clock in epoch milliseconds. Every deadline of the device service runs on it, so a test passes a fake
 * clock and fires a 120 s bound without waiting for it.
 */
export type Timers = {
  readonly after: (ms: number, fn: () => void) => () => void
  readonly now: () => number
}

/** The longest wait a timer holds, about 24.8 days. A longer one, or an endless one, would fire after 1 ms. */
const LONGEST_WAIT_MS = 2 ** 31 - 1

// The device service's own waits never keep the process alive: a long-lived engine-side client, not a CLI verb.
export const realTimers: Timers = {
  after: (ms, fn) => {
    const timer = setTimeout(fn, Math.min(ms, LONGEST_WAIT_MS))
    timer.unref?.()
    return () => clearTimeout(timer)
  },
  now: () => Date.now(),
}

/** The local API client's handshake and request bounds (`ConnectOptions.handshakeTimer`/`requestTimer`) on `timers`. */
export const deadlineTimerOf =
  (timers: Timers): DeadlineTimer =>
  (expire, ms) =>
    timers.after(ms, expire)

/** Bounds `work` on `timers`, rejecting with `onTimeout()` once `waitMs` elapses. */
export const withDeadline = <T>(work: Promise<T>, timers: Timers, waitMs: number, onTimeout: () => Error): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const cancel = timers.after(waitMs, () => {
      work.catch(() => undefined)
      reject(onTimeout())
    })
    work.then(
      (value) => (cancel(), resolve(value)),
      (error: unknown) => (cancel(), reject(error)),
    )
  })
