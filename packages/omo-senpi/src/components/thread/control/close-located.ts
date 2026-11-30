import type { ThreadCloseInput, ThreadToolResult } from "../contracts"
import { retireThread } from "../retired"
import { retirementHere } from "../retirement-here"
import type { LocatedControl } from "./locate"
import type { GatewayStore } from "../gateway/store"
import { closeOptions, closeThread, dropHeldOnClose } from "./operations"
import { controlIdentity } from "./port"

/**
 * `thread_close` of a located thread (the tools and the SDK): a close retires the thread (`retired.ts`), live or not, so
 * no later delivery, wake or reopen for a read or a send resumes it (2026-11-27). A thread nothing runs is retired
 * without a record to the engine (`retired`); one already retired answers `already_retired`. `sessions` absent (a
 * surface with no session directory) closes as before, retiring nothing. With this device's gateway `store`, a thread
 * nothing runs first answers for the messages the gateway holds for it (#14648, `dropHeldOnClose`): a plain close is
 * refused while it holds any, `force` or `graceful` drops them and lists them in `dropped_deliveries`.
 */
export async function closeLocated(
  located: Exclude<LocatedControl, { readonly kind: "error" }>,
  value: Pick<ThreadCloseInput, "force" | "graceful" | "wait_ms" | "role" | "successor">,
  retirement: { readonly sessions: string | undefined; readonly now: () => number },
  store?: GatewayStore,
): Promise<ThreadToolResult> {
  const { sessions } = retirement
  const retire = (thread: string): void => {
    if (sessions === undefined) return
    retireThread(sessions, thread, {
      retired_at: retirement.now(),
      ...(value.role === undefined ? {} : { role: value.role }),
      ...(value.successor === undefined ? {} : { successor: value.successor }),
    })
  }
  if (located.kind === "not_live") {
    if (sessions !== undefined && retirementHere(sessions, located.thread_id) !== undefined)
      return {
        kind: "ok",
        ...controlIdentity(located),
        dropped_deliveries: [],
        closed: false,
        reason: "already_retired",
      }
    const held = store === undefined ? [] : await dropHeldOnClose(store, located, closeOptions(value))
    if (!Array.isArray(held)) return held as ThreadToolResult
    const answer = {
      kind: "ok" as const,
      ...controlIdentity(located),
      dropped_deliveries: [...(held as readonly string[])],
    }
    if (sessions === undefined) return { ...answer, closed: false, reason: "not_live" }
    retire(located.thread_id)
    return { ...answer, closed: true, reason: "retired" }
  }
  const closed = await closeThread(located.control, closeOptions(value))
  if (closed.kind !== "ok" || sessions === undefined) return closed
  retire(located.control.thread_id)
  return "reason" in closed && closed.reason === "not_live" ? { ...closed, closed: true, reason: "retired" } : closed
}
