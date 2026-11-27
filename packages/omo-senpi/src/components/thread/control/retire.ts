import type { ThreadCloseInput, ThreadCreateInput, ThreadToolResult } from "../contracts"
import type { GatewayStore } from "../gateway/store"
import type { Retirement, RetirementReason } from "../gateway/store-retirement"
import type { LocatedControl } from "./locate"
import { closeOptions, closeThread } from "./operations"
import { controlIdentity } from "./port"

/**
 * The one place omo retires a session and the one place it brings a retired session back (#15211). The engine's own
 * marker (senpi#7581: `retireSession` for a session no host runs, `open_session` with `reopenRetired`) joins these
 * functions when omo pins an engine that advertises `session_retirement`; until then the mark lives in this device's
 * gateway store only, and every close answer says so (`engine_enforced: false`).
 */
const ENGINE_ENFORCED = false

export async function retireSession(
  store: GatewayStore,
  durableId: string,
  reason: RetirementReason,
  now: number,
  successor?: string,
): Promise<{ readonly already: boolean; readonly retirement: Retirement | null }> {
  const prior = await store.retirement(durableId)
  if (prior !== null) return { already: true, retirement: prior }
  return {
    already: false,
    retirement: await store.retire({
      durable_id: durableId,
      now,
      reason,
      ...(successor === undefined ? {} : { successor }),
    }),
  }
}

/**
 * thread_close for every surface (tool, SDK, CLI): a session this device holds is retired, live or not; a thread another
 * device holds that runs nowhere has nothing to close here (that device's engine keeps its retirement).
 */
export async function closeRetiring(
  store: GatewayStore,
  located: Exclude<LocatedControl, { readonly kind: "error" }>,
  value: ThreadCloseInput,
  now: number,
): Promise<ThreadToolResult> {
  if (located.kind === "not_live") {
    // Only the holder can retire it (#15268); the answer says it was not retired and where to close it.
    if (located.device !== undefined)
      return {
        kind: "ok",
        ...controlIdentity(located),
        closed: false,
        reason: "not_live",
        dropped_deliveries: [],
        retired: false,
        next_action: `Not retired: device ${located.device} holds this session. Close it from that device (tool.thread_close in an eval cell there) to retire it.`,
      }
    const retired = await retireSession(store, located.thread_id, "close", now)
    return {
      kind: "ok",
      ...controlIdentity(located),
      closed: true,
      reason: retired.already ? "already_retired" : "retired",
      dropped_deliveries: [],
      engine_enforced: ENGINE_ENFORCED,
    }
  }
  const closed = await closeThread(located.control, closeOptions(value))
  if (closed.kind !== "ok" || !("closed" in closed) || !closed.closed || located.control.device !== undefined)
    return closed
  await retireSession(store, located.control.thread_id, "close", now)
  return { ...closed, engine_enforced: ENGINE_ENFORCED }
}

/** thread_create({ thread }) for every surface: the explicit reopen is the one way a retired session takes deliveries again. */
export async function reopenOnCreate(
  store: GatewayStore,
  value: ThreadCreateInput,
  created: ThreadToolResult,
): Promise<ThreadToolResult> {
  if (
    value.thread !== undefined &&
    created.kind === "ok" &&
    "thread" in created &&
    typeof created.thread === "string" &&
    !("device" in created && created.device !== undefined)
  )
    await store.unretire({ durable_id: created.thread, now: store.now() })
  return created
}
