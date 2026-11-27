import { transaction, write, type StoreContext } from "./store-ops"

/**
 * #15211: a session closed on request, or whose seat was taken over, is retired. Deliveries to it are refused instead of
 * resuming it; only an explicit reopen (thread_create({ thread })) clears the mark. One row per retired session in
 * `retired_sessions` (schema v17).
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
  readonly now: number
  readonly reason: RetirementReason
  readonly successor?: string
}

/** Marks the session retired; a session already retired keeps its first mark. Answers the mark in force. */
export async function retire(ctx: StoreContext, request: RetireRequest): Promise<Retirement> {
  await transaction(ctx, "retire_session", () => {
    write(
      ctx,
      "INSERT OR IGNORE INTO retired_sessions (durable_id, retired_at, reason, successor) VALUES (?, ?, ?, ?)",
      [request.durable_id, request.now, request.reason, request.successor ?? null],
    )
  })
  return retirement(ctx, request.durable_id) as Retirement
}

export function retirement(ctx: StoreContext, durableId: string): Retirement | null {
  const row = ctx.sql.one(
    ["retired_at", "reason", "successor"],
    "SELECT retired_at, reason, successor FROM retired_sessions WHERE durable_id = ?",
    [durableId],
  )
  if (row === undefined || typeof row.retired_at !== "number") return null
  return {
    retired_at: row.retired_at,
    reason: row.reason === "takeover" ? "takeover" : "close",
    ...(typeof row.successor === "string" ? { successor: row.successor } : {}),
  }
}

/** An explicit reopen by a caller with authority: deliveries flow again. Answers whether a mark was cleared. */
export async function unretire(ctx: StoreContext, durableId: string): Promise<boolean> {
  if (retirement(ctx, durableId) === null) return false
  await transaction(ctx, "unretire_session", () => {
    write(ctx, "DELETE FROM retired_sessions WHERE durable_id = ?", [durableId])
  })
  return true
}
