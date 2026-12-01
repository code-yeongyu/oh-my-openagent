import type { GatewayEndpointKind } from "./adapter"
import { transaction, write, type StoreContext } from "./store-ops"

export type SessionOwner = {
  readonly incarnation: string | null
  readonly endpoint: { readonly socket: string; readonly kind: GatewayEndpointKind } | null
}
export type RegisterIncarnationRequest = {
  readonly durable_id: string
  readonly incarnation: string
  readonly endpoint?: { readonly socket: string; readonly kind: GatewayEndpointKind }
}
export type ClearEndpointRequest = Pick<RegisterIncarnationRequest, "durable_id" | "incarnation">
/** A session a registration published on an endpoint socket: the owner `sessionOwner` reads, from the socket's side. */
export type PublishedSession = { readonly durable_id: string; readonly socket: string }

/** The endpoint and its fencing token become visible in the same transaction. */
export async function registerIncarnation(ctx: StoreContext, request: RegisterIncarnationRequest): Promise<void> {
  await transaction(ctx, "register_incarnation", () => {
    write(
      ctx,
      `INSERT INTO session_meta (durable_id, next_seq, incarnation, endpoint_socket, endpoint_kind)
       VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM deliveries WHERE target_durable_id = ?), ?, ?, ?)
       ON CONFLICT(durable_id) DO UPDATE SET incarnation = excluded.incarnation,
       endpoint_socket = excluded.endpoint_socket, endpoint_kind = excluded.endpoint_kind`,
      [
        request.durable_id,
        request.durable_id,
        request.incarnation,
        request.endpoint?.socket ?? null,
        request.endpoint?.kind ?? null,
      ],
    )
  })
}

/** A late exit owns only its incarnation, never its successor's endpoint. */
export async function clearEndpoint(ctx: StoreContext, request: ClearEndpointRequest): Promise<void> {
  await transaction(ctx, "clear_endpoint", () => {
    write(
      ctx,
      "UPDATE session_meta SET endpoint_socket = NULL, endpoint_kind = NULL WHERE durable_id = ? AND incarnation = ?",
      [request.durable_id, request.incarnation],
    )
  })
}

/**
 * The sessions registrations published on any of `sockets`: the same rows `sessionOwner` reads one id at a time, so a
 * listing names the holder of a thread exactly as a send to it finds that holder (#16025).
 */
export function sessionsPublishedOn(ctx: StoreContext, sockets: readonly string[]): readonly PublishedSession[] {
  if (sockets.length === 0) return []
  return ctx.sql
    .all(
      ["durable_id", "endpoint_socket"],
      `SELECT durable_id, endpoint_socket FROM session_meta WHERE incarnation IS NOT NULL AND endpoint_socket IN (${sockets.map(() => "?").join(", ")})`,
      [...sockets],
    )
    .flatMap((row) =>
      typeof row.durable_id === "string" && typeof row.endpoint_socket === "string"
        ? [{ durable_id: row.durable_id, socket: row.endpoint_socket }]
        : [],
    )
}

/**
 * A session no registration ever published means legacy discovery; a published one without an
 * endpoint means queued offline. A delivery also creates the row (its sequence counter) with no
 * incarnation, so only a row a registration wrote counts as published.
 */
export function sessionOwner(ctx: StoreContext, durableId: string): SessionOwner | null {
  const row = ctx.sql.one(
    ["incarnation", "endpoint_socket", "endpoint_kind"],
    "SELECT incarnation, endpoint_socket, endpoint_kind FROM session_meta WHERE durable_id = ?",
    [durableId],
  )
  if (row === undefined || typeof row.incarnation !== "string") return null
  return {
    incarnation: row.incarnation,
    endpoint:
      typeof row.endpoint_socket === "string" && (row.endpoint_kind === "tui" || row.endpoint_kind === "rpc_host")
        ? { socket: row.endpoint_socket, kind: row.endpoint_kind }
        : null,
  }
}
