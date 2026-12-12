import type { Timers } from "@oh-my-opencode/device-service-core/device-service"

import type { CallOptions, OmoFailure } from "../contract"
import { OMO_CODE_REGISTRY } from "../contract/codes"

/** deadline_ms on the given timers (the root's remoteTimers port, a test's virtual clock) or on wall time. */
const deadline = (ms: number, timers: Timers | undefined): AbortSignal => {
  if (timers === undefined) return AbortSignal.timeout(ms)
  const controller = new AbortController()
  timers.after(ms, () => controller.abort(new DOMException("The call passed its deadline_ms.", "TimeoutError")))
  return controller.signal
}

/** A call's signal and deadline_ms as one signal, or undefined when it has neither. */
export const waitSignal = (options: CallOptions, timers?: Timers): AbortSignal | undefined => {
  const signals = [
    ...(options.signal === undefined ? [] : [options.signal]),
    ...(options.deadline_ms === undefined ? [] : [deadline(options.deadline_ms, timers)]),
  ]
  return signals.length === 0 ? undefined : AbortSignal.any(signals)
}

/** What a call that signal stopped answers: timeout once its deadline passed, cancelled otherwise. */
export const stoppedBy = (signal: AbortSignal): OmoFailure => ({
  kind: "error",
  error:
    signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"
      ? {
          code: "timeout",
          message: "The call passed its deadline_ms.",
          next_action: OMO_CODE_REGISTRY.timeout.next_action,
        }
      : {
          code: "cancelled",
          message: "The call was cancelled by its signal.",
          next_action: OMO_CODE_REGISTRY.cancelled.next_action,
        },
})

// A read whose core takes neither option (contract/cancellation.ts ROOT_RACED_CALLS) is honoured on the answer (design lane
// ruling (A)): the caller's signal or deadline answers cancelled or timeout at once, while the read, which changes
// nothing, runs on until close() aborts it. Its late result and late rejection are both dropped here.
export function answeredInTime<T>(read: () => Promise<T>): (input?: unknown, options?: CallOptions) => Promise<T> {
  return (_input, options = {}) => {
    const signal = waitSignal(options)
    if (signal === undefined) return read()
    const stopped = (): T => stoppedBy(signal) as T
    if (signal.aborted) return Promise.resolve(stopped())
    const reading = read()
    reading.catch(() => undefined)
    // The caller's signal can outlive many calls: each call's listener leaves it once the call is answered.
    let onAbort!: () => void
    const cancelled = new Promise<T>((resolve) => {
      onAbort = () => resolve(stopped())
      signal.addEventListener("abort", onAbort, { once: true })
    })
    return Promise.race([reading, cancelled]).finally(() => signal.removeEventListener("abort", onAbort))
  }
}
