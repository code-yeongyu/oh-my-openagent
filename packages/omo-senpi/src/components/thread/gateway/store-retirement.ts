import { transaction, write, type StoreContext } from "./store-ops"

/**
 * #15211: a session closed on request, or whose seat was taken over, is retired. Deliveries to it are refused instead of
 * resuming it; only an explicit reopen (thread_create({ thread })) lifts the mark. One row per session in
 * `retired_sessions` (schema v17): a reopen stamps `reopened_at`, so a close older than the reopen (a transcript's
 * recorded close read again by the waker) never retires the session a second time, and a later close does.
 */
export type RetirementReason = "close" | "takeover"
export type Retirement = {
  readonly retired_at: number
  readonly reason: RetirementReason
  /** The session that holds the work now, when the takeover named one. */
  readonly successor?: string
}
export type RetireRequest = {
  readonly durable_id: string
  /** When the session was closed: now for a close this call makes, the transcript's time for a recorded one. */
  readonly now: number
  readonly reason: RetirementReason
  readonly successor?: string
}

const ACTIVE = "(reopened_at IS NULL OR reopened_at < retired_at)"

/** Marks the session retired unless it already is, or a reopen came after this close. Answers the mark in force. */
export async function retire(ctx: StoreContext, request: RetireRequest): Promise<Retirement | null> {
  await transaction(ctx, "retire_session", () => {
    write(
      ctx,
      `INSERT INTO retired_sessions (durable_id, retired_at, reason, successor) VALUES (?, ?, ?, ?)
       ON CONFLICT(durable_id) DO UPDATE SET retired_at = excluded.retired_at, reason = excluded.reason,
         successor = excluded.successor, reopened_at = NULL
       WHERE retired_sessions.reopened_at IS NOT NULL AND retired_sessions.reopened_at >= retired_sessions.retired_at
         AND retired_sessions.reopened_at < excluded.retired_at`,
      [request.durable_id, request.now, request.reason, request.successor ?? null],
    )
  })
  return retirement(ctx, request.durable_id)
}

export function retirement(ctx: StoreContext, durableId: string): Retirement | null {
  const row = ctx.sql.one(
    ["retired_at", "reason", "successor"],
    `SELECT retired_at, reason, successor FROM retired_sessions WHERE durable_id = ? AND ${ACTIVE}`,
    [durableId],
  )
  if (row === undefined || typeof row.retired_at !== "number") return null
  return {
    retired_at: row.retired_at,
    reason: row.reason === "takeover" ? "takeover" : "close",
    ...(typeof row.successor === "string" ? { successor: row.successor } : {}),
  }
}

/** An explicit reopen by a caller with authority: deliveries flow again. Answers whether a mark was lifted. */
export async function unretire(ctx: StoreContext, request: { readonly durable_id: string; readonly now: number }): Promise<boolean> {
  if (retirement(ctx, request.durable_id) === null) return false
  await transaction(ctx, "unretire_session", () => {
    write(ctx, `UPDATE retired_sessions SET reopened_at = ? WHERE durable_id = ? AND ${ACTIVE}`, [
      request.now,
      request.durable_id,
    ])
  })
  return true
}
