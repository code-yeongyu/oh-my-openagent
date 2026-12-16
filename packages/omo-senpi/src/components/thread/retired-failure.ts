import { threadToolFailure, type ThreadToolFailure } from "./errors"

/** A retirement of a thread (#15211): when it was retired, and the role it held and who holds it now, when a takeover says. */
export type Retirement = {
  readonly retired_at: number
  readonly role?: string
  readonly successor?: string
}

/**
 * The refusal of a delivery, read or wake of a retired thread. A leaf module: the senders that only refuse (the relay
 * transport in the SDK root) take it without the mark store's file code.
 */
export function retiredFailure(
  thread: string,
  retirement: Retirement,
  device?: string,
): { readonly kind: "error"; readonly error: ThreadToolFailure } {
  const handedTo =
    retirement.successor === undefined
      ? ""
      : ` Its ${retirement.role === undefined ? "role" : `role ${retirement.role}`} is held by ${retirement.successor} now.`
  return {
    kind: "error",
    error: threadToolFailure(
      "target_retired",
      `Thread ${thread} was retired at ${new Date(retirement.retired_at).toISOString()} and takes no message.${handedTo}`,
      retirement.successor === undefined
        ? "Send to the session that holds its role now; reopen it with tool.thread_create({ thread }) only if it must run again."
        : `Send to ${retirement.successor} instead.`,
      {
        thread,
        retired_at: new Date(retirement.retired_at).toISOString(),
        ...(retirement.role === undefined ? {} : { role: retirement.role }),
        ...(retirement.successor === undefined ? {} : { successor: retirement.successor }),
        ...(device === undefined ? {} : { device }),
      },
    ),
  }
}

/**
 * A retirement as senpi records it (`{ retiredAt, reason }`, senpi#7581): its `find_session.found.retirement` and the
 * marker its store keeps. Anything else is no retirement.
 */
export function engineRetirementOf(value: unknown): Retirement | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const retiredAt = Reflect.get(value, "retiredAt")
  const at = typeof retiredAt === "string" ? Date.parse(retiredAt) : Number.NaN
  return Number.isFinite(at) ? { retired_at: at } : undefined
}
