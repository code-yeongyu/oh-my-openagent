import { OPEN_STATES } from "./constants"
import type { StoreContext } from "./store-ops"

/**
 * Turn ids promised to follow-ups (#15871). A follow-up queued for a session is promised the next id above every id the
 * session reported issuing and every id already promised to any of its deliveries, inside the enqueue's own transaction,
 * so two senders never promise one id. The drain tells the session's engine the floor (`reserveTurnsThrough`), so no
 * other run takes a promised id, and starts each follow-up at its own id.
 */
export function reserveTurn(ctx: StoreContext, targetDurableId: string): number {
  const row = ctx.sql.one(
    ["issued", "reserved"],
    `SELECT
       COALESCE((SELECT turn_epoch_issued FROM session_meta WHERE durable_id = ?), 0) AS issued,
       COALESCE((SELECT MAX(reserved_turn_epoch) FROM deliveries WHERE target_durable_id = ?), 0) AS reserved`,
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
       COALESCE((SELECT MAX(reserved_turn_epoch) FROM deliveries WHERE target_durable_id = ? AND state IN ${OPEN_STATES}), 0) AS reserved`,
    [targetDurableId, targetDurableId],
  )
  return { turn_epoch_issued: Number(row?.issued ?? 0), reserved_through: Number(row?.reserved ?? 0) }
}

/**
 * The upsert that records a session's issued id: it writes only when the id rises, so a pass that learns nothing new
 * still writes nothing; `next_seq` is set only for a session not yet seen.
 */
export const NOTE_TURN_ISSUED_SQL = `INSERT INTO session_meta (durable_id, next_seq, turn_epoch_issued)
  VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM deliveries WHERE target_durable_id = ?), ?)
  ON CONFLICT(durable_id) DO UPDATE SET turn_epoch_issued = excluded.turn_epoch_issued
  WHERE COALESCE(turn_epoch_issued, 0) < excluded.turn_epoch_issued`
