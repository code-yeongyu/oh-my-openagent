import type { ThreadCloseInput, ThreadToolResult } from "../contracts"
import type { HolderRetirement } from "../remote/holder-retire"
import type { RemoteSessionRow } from "../remote/ports"
import { retireThread } from "../retired"
import { failure } from "../tools/internals"
import { retirementHere } from "../retirement-here"
import type { LocatedControl } from "./locate"
import type { GatewayStore } from "../gateway/store"
import { closeOptions, closeThread, dropHeldOnClose } from "./operations"
import { controlIdentity, type SessionControl } from "./port"

/** The device holding a thread, as a close reaches it: its engine's retirement, and its live session when it runs one. */
export type HolderPort = {
  readonly retire: (device: string, durableId: string) => Promise<HolderRetirement>
  readonly control: (
    row: RemoteSessionRow,
  ) => Promise<
    | { readonly kind: "control"; readonly control: SessionControl }
    | { readonly kind: "error"; readonly result: ThreadToolResult }
  >
}

/** A holder's answer that is no retirement, as the close's answer; `undefined` when the holder retired it or cannot. */
function holderRefusal(held: HolderRetirement, device: string, thread: string): ThreadToolResult | undefined {
  const details = { device, thread }
  if (held.kind === "failed") return held.result
  if (held.kind === "absent")
    return failure(
      "not_found",
      `Device ${device} holds no session file for ${thread}; nothing was retired.`,
      "Call thread_list with all_scope (tool.thread_list({ all_scope: true }) in an eval cell) to find where the thread lives now.",
      details,
    )
  return undefined
}

/**
 * `thread_close` of a located thread (the tools and the SDK): a close retires the thread (`retired.ts`), live or not, so
 * no later delivery, wake or reopen for a read or a send resumes it (2026-11-27). A thread nothing runs is retired here
 * and, through `holder`, on the device that holds it (omo#15268), or by this device's own `engine` (#15211); one already
 * retired answers `already_retired`. `sessions` absent (a surface with no session directory) closes as before, retiring
 * nothing. With this device's gateway `store`, a thread nothing runs first answers for the messages the gateway holds for
 * it (#14648, `dropHeldOnClose`): a plain close is refused while it holds any, `force` or `graceful` drops them and lists
 * them in `dropped_deliveries`.
 */
export async function closeLocated(
  located: Exclude<LocatedControl, { readonly kind: "error" }>,
  value: Pick<ThreadCloseInput, "force" | "graceful" | "wait_ms" | "role" | "successor">,
  retirement: {
    readonly sessions: string | undefined
    readonly now: () => number
    /** The device that holds a thread (omo#15268): this device's mark alone leaves it resumable there. */
    readonly holder?: HolderPort
    /** This device's own engine (#15211's engine half): without its record, its handover and restart restores reopen it. */
    readonly engine?: (durableId: string) => Promise<HolderRetirement>
  },
  store?: GatewayStore,
): Promise<ThreadToolResult> {
  const { sessions, holder } = retirement
  // An engine that cannot retire by id, or that did not answer, leaves the thread retired for omo only: the answer says so.
  const engineRetired = async (durableId: string): Promise<{ readonly engine_retired?: false }> => {
    if (retirement.engine === undefined) return {}
    const answer = await retirement.engine(durableId).catch(() => undefined)
    return answer?.kind === "retired" || answer?.kind === "absent" ? {} : { engine_retired: false }
  }
  const retire = (thread: string): void => {
    if (sessions === undefined) return
    retireThread(sessions, thread, {
      retired_at: retirement.now(),
      ...(value.role === undefined ? {} : { role: value.role }),
      ...(value.successor === undefined ? {} : { successor: value.successor }),
    })
  }
  if (located.kind === "ended") {
    const before = sessions === undefined ? undefined : retirementHere(sessions, located.thread_id)
    // A repeat close asks the engine again (an engine that missed the first close retires it now); a thread another
    // device holds goes to that device below, whose own answer says whether it was already retired there.
    if (before !== undefined && !(located.row !== undefined && holder !== undefined))
      return {
        kind: "ok",
        ...controlIdentity(located),
        dropped_deliveries: [],
        closed: false,
        reason: "already_retired",
        ...(await engineRetired(located.thread_id)),
      }
    const held = store === undefined ? [] : await dropHeldOnClose(store, located, closeOptions(value))
    if (!Array.isArray(held)) return held as ThreadToolResult
    const answer = {
      kind: "ok" as const,
      ...controlIdentity(located),
      dropped_deliveries: [...(held as readonly string[])],
    }
    if (sessions === undefined) return { ...answer, closed: false, reason: "already_closed" }
    if (located.row !== undefined && holder !== undefined) {
      const device = located.row.device
      const onHolder = await holder.retire(device, located.row.durable_id ?? located.thread_id)
      // The listing lagged: b's engine runs it. The live close owns it, and retires it once it ends.
      if (onHolder.kind === "live") {
        const live = await holder.control(located.row)
        if (live.kind === "error") return live.result
        return await closeLocated(
          { kind: "control", control: live.control, row: located.row },
          value,
          retirement,
          store,
        )
      }
      const refused = holderRefusal(onHolder, device, located.thread_id)
      if (refused !== undefined) return refused
      if (before === undefined) retire(located.thread_id)
      if (before !== undefined || (onHolder.kind === "retired" && onHolder.already))
        return { ...answer, closed: false, reason: "already_retired" }
      return {
        ...answer,
        closed: true,
        reason: "retired",
        ...(onHolder.kind === "unenforced" ? { engine_retired: false } : {}),
      }
    }
    retire(located.thread_id)
    return { ...answer, closed: true, reason: "retired", ...(await engineRetired(located.thread_id)) }
  }
  const closed = await closeThread(located.control, closeOptions(value))
  if (closed.kind !== "ok" || sessions === undefined) return closed
  retire(located.control.thread_id)
  // The close ended the session there; its engine is asked to retire it too, so no restore or plain open revives it.
  if (located.row !== undefined && holder !== undefined && "closed" in closed && closed.closed) {
    const held = await holder.retire(located.row.device, located.row.durable_id ?? located.control.thread_id)
    if (held.kind !== "retired") return { ...closed, engine_retired: false }
  }
  if (located.row === undefined && "closed" in closed && closed.closed)
    return { ...closed, ...(await engineRetired(located.control.thread_id)) }
  return "reason" in closed && closed.reason === "already_closed"
    ? { ...closed, closed: true, reason: "retired" }
    : closed
}
