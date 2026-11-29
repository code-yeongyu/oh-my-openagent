import type { ThreadCloseInput, ThreadToolResult } from "../contracts"
import type { HolderRetirement } from "../remote/holder-retire"
import type { RemoteSessionRow } from "../remote/ports"
import { retireThread } from "../retired"
import { failure } from "../tools/internals"
import { retirementHere } from "../wake/session-target"
import type { LocatedControl } from "./locate"
import { closeOptions, closeThread } from "./operations"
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
  if (located.kind === "not_live") {
    const answer = { kind: "ok" as const, ...controlIdentity(located), dropped_deliveries: [] }
    if (sessions === undefined) return { ...answer, closed: false, reason: "not_live" }
    if (located.row !== undefined && holder !== undefined) {
      const device = located.row.device
      const held = await holder.retire(device, located.row.durable_id ?? located.thread_id)
      // The listing lagged: b's engine runs it. The live close owns it, and retires it once it ends.
      if (held.kind === "live") {
        const live = await holder.control(located.row)
        if (live.kind === "error") return live.result
        return await closeLocated({ kind: "control", control: live.control, row: located.row }, value, retirement)
      }
      const refused = holderRefusal(held, device, located.thread_id)
      if (refused !== undefined) return refused
      const before = retirementHere(sessions, located.thread_id)
      if (before === undefined) retire(located.thread_id)
      if (before !== undefined || (held.kind === "retired" && held.already))
        return { ...answer, closed: false, reason: "already_retired" }
      return {
        ...answer,
        closed: true,
        reason: "retired",
        ...(held.kind === "unenforced" ? { engine_retired: false } : {}),
      }
    }
    const already = retirementHere(sessions, located.thread_id) !== undefined
    if (!already) retire(located.thread_id)
    const enforced = await engineRetired(located.thread_id)
    return already
      ? { ...answer, closed: false, reason: "already_retired", ...enforced }
      : { ...answer, closed: true, reason: "retired", ...enforced }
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
  return "reason" in closed && closed.reason === "not_live" ? { ...closed, closed: true, reason: "retired" } : closed
}
