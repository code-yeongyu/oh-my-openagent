/** senpi's supervisor refuses a challenge its engine did not answer within the budget with this code (senpi#7055). */
export const RPC_HOST_OVERLOADED = "host_overloaded"

/**
 * The host refused the handshake's first frame before admission (`host_overloaded`, `host_unavailable`, ...). A refusal
 * makes no identity claim, so it is never an identity failure and no key record is consulted for it (#16235). The
 * supervisor closes the connection after it, so nothing after the challenge reached the host.
 */
export class RpcHostRefusalError extends Error {
  constructor(
    readonly code: string,
    endpoint: string,
    /** Set when the host named one: when a new connection may succeed. */
    readonly retryAfterMs?: number,
  ) {
    super(`${code}:${endpoint}: the host refused the connection before authenticating it`)
  }
}

/** A refusal's `errorData.retry_after_ms`, when it is a usable wait. */
export function refusalRetryAfter(errorData: unknown): number | undefined {
  const value =
    typeof errorData === "object" && errorData !== null
      ? (errorData as Record<string, unknown>).retry_after_ms
      : undefined
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** The wait before one redial of a call refused as overloaded, or undefined when it must not be redialed in `remainingMs`. */
export function overloadedRedialDelay(error: unknown, remainingMs: number): number | undefined {
  if (!(error instanceof RpcHostRefusalError) || error.code !== RPC_HOST_OVERLOADED) return undefined
  const delay = error.retryAfterMs ?? 0
  return delay < remainingMs ? delay : undefined
}

/** Waits `ms` before that redial; the caller's abort ends the wait with `aborted()`. */
export function waitBeforeRedial(ms: number, signal: AbortSignal | undefined, aborted: () => Error): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted === true) return reject(aborted())
    const onAbort = () => {
      clearTimeout(timer)
      reject(aborted())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}
