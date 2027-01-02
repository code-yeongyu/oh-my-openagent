import { OPEN_STATES, QUEUED_TTL_MS } from "./constants"
import { transaction, write, type StoreContext } from "./store-ops"

/**
 * Turn ids promised to follow-ups (#15871). A follow-up queued for a session is promised the next id above every id the
 * session reported issuing and every id already promised to any of its deliveries, inside the enqueue's own transaction,
 * so two senders never promise one id. The drain tells the session's engine the floor (`reserveTurnsThrough`), so no
 * other run takes a promised id, and starts each follow-up at its own id.
 */
export function reserveTurn(ctx: StoreContext, targetDurableId: string): number {
  const row = ctx.sql.one(
    ["issued", "reserved"],
    // `IS NOT NULL` states what MAX already implies, so SQLite can take the answer from the v23 partial
    // covering index's last entry for the session instead of fetching every delivery it ever got (#18164).
    `SELECT
       COALESCE((SELECT turn_epoch_issued FROM session_meta WHERE durable_id = ?), 0) AS issued,
       COALESCE((SELECT MAX(reserved_turn_epoch) FROM deliveries WHERE target_durable_id = ? AND reserved_turn_epoch IS NOT NULL), 0) AS reserved`,
    [targetDurableId, targetDurableId],
  )
  return Math.max(Number(row?.issued ?? 0), Number(row?.reserved ?? 0)) + 1
}

/** What a session's drain tells its engine: the highest id it reported issuing, and the highest one still promised. */
export function turnFloor(
  ctx: StoreContext,
  targetDurableId: string,
): { readonly turn_epoch_issued: number; readonly reserved_through: number } {
  const row = ctx.sql.one(
    ["issued", "reserved"],
    `SELECT
       COALESCE((SELECT turn_epoch_issued FROM session_meta WHERE durable_id = ?), 0) AS issued,
       COALESCE((SELECT MAX(reserved_turn_epoch) FROM deliveries WHERE target_durable_id = ? AND state IN ${OPEN_STATES} AND reserved_turn_epoch IS NOT NULL), 0) AS reserved`,
    [targetDurableId, targetDurableId],
  )
  return { turn_epoch_issued: Number(row?.issued ?? 0), reserved_through: Number(row?.reserved ?? 0) }
}

/**
 * The engine refused a follow-up's promised id because a run already took it (a run began before the store learned of
 * it): the session's issued id is recorded and the follow-up is promised the next free id, in one transaction.
 */
export async function rereserveTurn(
  ctx: StoreContext,
  request: { readonly delivery_id: string; readonly target_durable_id: string; readonly issued: number },
): Promise<number> {
  return await transaction(ctx, "rereserve_turn", () => {
    if (request.issued > 0)
      write(ctx, NOTE_TURN_ISSUED_SQL, [request.target_durable_id, request.target_durable_id, request.issued])
    const next = reserveTurn(ctx, request.target_durable_id)
    write(ctx, "UPDATE deliveries SET reserved_turn_epoch = ? WHERE delivery_id = ?", [next, request.delivery_id])
    return next
  })
}

/**
 * A live receiver holds a follow-up in order behind its running turn or the question it waits on: the row does not
 * expire while it is held, and a receiver parked on a question names that wait, as a delivery it took in would. It writes
 * only when the wait changes or half the queued lifetime has passed, so repeated passes do not rewrite the row.
 */
export async function holdQueued(
  ctx: StoreContext,
  request: { readonly now: number; readonly delivery_id: string; readonly wait_kind: "approval" | null },
): Promise<boolean> {
  return await transaction(
    ctx,
    "hold_queued",
    () =>
      write(
        ctx,
        "UPDATE deliveries SET expires_at = ?, wait_kind = ?, mode_effective = 'follow_up' WHERE delivery_id = ? AND state = 'queued' AND (wait_kind IS NOT ? OR expires_at <= ? OR mode_effective IS NOT 'follow_up')",
        [
          request.now + QUEUED_TTL_MS,
          request.wait_kind,
          request.delivery_id,
          request.wait_kind,
          request.now + QUEUED_TTL_MS / 2,
        ],
      ) > 0,
  )
}

/**
 * The upsert that records a session's issued id: it writes only when the id rises, so a pass that learns nothing new
 * still writes nothing; `next_seq` is set only for a session not yet seen.
 */
export const NOTE_TURN_ISSUED_SQL = `INSERT INTO session_meta (durable_id, next_seq, turn_epoch_issued)
  VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM deliveries WHERE target_durable_id = ?), ?)
  ON CONFLICT(durable_id) DO UPDATE SET turn_epoch_issued = excluded.turn_epoch_issued
  WHERE COALESCE(turn_epoch_issued, 0) < excluded.turn_epoch_issued`
