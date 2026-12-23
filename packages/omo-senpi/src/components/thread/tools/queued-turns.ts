import type { ThreadToolResult } from "../contracts"
import type { GatewayStore } from "../gateway/store"
import type { DeliveryRow } from "../gateway/types"

export type QueuedTurn = { readonly turn_id: string; readonly status: "queued"; readonly delivery_id: string }

const WAITING: ReadonlySet<DeliveryRow["state"]> = new Set(["queued", "admitting"])

export function queuedTurnsOf(rows: readonly DeliveryRow[]): readonly QueuedTurn[] {
  return rows
    .filter((row) => row.mode_requested === "follow_up" && row.reserved_turn_epoch != null && WAITING.has(row.state))
    .toSorted((a, b) => a.seq - b.seq)
    .map((row) => ({ turn_id: String(row.reserved_turn_epoch), status: "queued", delivery_id: row.delivery_id }))
}

/**
 * A read lists the follow-ups waiting for their own turn (#15871) from this device's gateway store; a store that cannot
 * be read leaves the read whole and says why, as its parentage does.
 */
export async function withQueuedTurns(
  store: Pick<GatewayStore, "list">,
  read: ThreadToolResult,
): Promise<ThreadToolResult> {
  if (read.kind !== "ok" || !("thread" in read) || typeof read.thread !== "string") return read
  try {
    const queued = queuedTurnsOf(await store.list({ target_durable_id: read.thread, states: ["queued", "admitting"] }))
    return (queued.length === 0 ? read : { ...read, queued_turns: queued }) as ThreadToolResult
  } catch (error) {
    return { ...read, queued_turns_error: error instanceof Error ? error.message : String(error) } as ThreadToolResult
  }
}
