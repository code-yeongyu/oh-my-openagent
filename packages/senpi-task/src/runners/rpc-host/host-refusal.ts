/** senpi's supervisor refuses a challenge its engine did not answer within the budget with this code (senpi#7055). */
const RPC_HOST_OVERLOADED = "host_overloaded"

/** Host admission's refusal of a draining or unserved host; the thread tools' public name for it is `device_unavailable`. */
const RPC_HOST_UNAVAILABLE = "host_unavailable"

/**
 * The refusals a host answers the challenge with before admitting the connection: the auth filter's `auth_required`,
 * the supervisor's `host_overloaded` (senpi `rpc-auth-proof.ts`), `host_busy` (internal hop), or `host_unavailable` (a draining or
 * unserved host). Any other `success: false` (an older host's `unknown_command`) is not one and keeps the
 * unchallenged-host path.
 */
const PRE_ADMISSION_REFUSALS: ReadonlySet<string> = new Set([
  "auth_required",
  RPC_HOST_OVERLOADED,
  "host_busy",
  RPC_HOST_UNAVAILABLE,
])

/** The pre-admission refusal code a challenge answer carries, if it is one. */
export function preAdmissionRefusal(reply: Readonly<Record<string, unknown>>): string | undefined {
  if (reply.success !== false) return undefined
  const code = typeof reply.errorCode === "string" ? reply.errorCode : reply.error
  return typeof code === "string" && PRE_ADMISSION_REFUSALS.has(code) ? code : undefined
}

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

/**
 * The host's admission refused the handshake as `host_unavailable` (a draining or unserved host): the wire code of what
 * the thread tools and SDK name `device_unavailable`. Read by its `code`, not `instanceof`: the thread SDK and the thread
 * client sidecar each bundle their own copy of the class, and the dial's error crosses between them. Answers what the
 * refusal says after its code (the endpoint and why), or undefined for any other error.
 */
export function hostUnavailableRefusal(error: unknown): string | undefined {
  if (!(error instanceof Error) || Reflect.get(error, "code") !== RPC_HOST_UNAVAILABLE) return undefined
  const prefix = `${RPC_HOST_UNAVAILABLE}:`
  return error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message
}

/**
 * A thread result code as the current build names it. A result stored before #16510 (a tool receipt replays it for 30
 * days) may carry this refusal's wire code where today's result answers `device_unavailable`; any other code is kept.
 */
export function currentThreadCode<T>(code: T): T | "device_unavailable" {
  return code === RPC_HOST_UNAVAILABLE ? "device_unavailable" : code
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
