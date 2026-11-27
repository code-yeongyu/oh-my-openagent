import type { GatewayStore } from "../gateway/store"
import type { DeliveryRow } from "../gateway/types"

/**
 * A close on request retires the session (#15211, which reverses #14273's "a row queued after the close wakes it"):
 * the close the transcript records (`session-target.ts` `closed_at`) is written to the store as a retirement unless an
 * explicit reopen came after it, and every row still `queued` for a retired session is refused `target_closed`, whoever
 * wrote it and whenever, so no delivery resumes it; only thread_create({ thread }) lifts the mark. Answers the
 * session's rows that are still queued.
 */
export async function settleClosedIntake(
  store: GatewayStore,
  durableId: string,
  closedAt: number | undefined,
): Promise<readonly DeliveryRow[]> {
  const queued = (await store.list({ target_durable_id: durableId })).filter((row) => row.state === "queued")
  const retired =
    closedAt === undefined
      ? (await store.retirement(durableId)) !== null
      : (await store.retire({ durable_id: durableId, now: closedAt, reason: "close" })) !== null
  if (!retired) return queued
  // A refusal that answers false lost to another path that already took the row out of `queued`: either way it is gone.
  for (const row of queued)
    await store.refuseQueued({ now: store.now(), delivery_id: row.delivery_id, reason: "target_closed" })
  return []
}
