import { createHash } from "node:crypto"
import type { StoreContext } from "./store-ops"

/** BLOB and TEXT are distinct SQLite primary keys even when the caller supplies a hex digest as its own key. */
export const receiptDigest = (principal: string, operation: string, key: string) =>
  createHash("sha256")
    .update(principal + "\0" + operation + "\0" + key)
    .digest()

/** Run under the caller's transaction/snapshot: a live legacy owner still completes its original TEXT slot. New and expired keys use the digest. */
export function receiptStorageKey(
  ctx: StoreContext,
  principal: string,
  operation: string,
  key: string,
  now: number,
): string | Uint8Array {
  const digest = receiptDigest(principal, operation, key)
  const held = ctx.sql.one(
    ["format"],
    "SELECT typeof(idempotency_key) AS format FROM receipts WHERE principal=? AND operation=? AND idempotency_key IN (?,?) AND expires_at>? ORDER BY typeof(idempotency_key) LIMIT 1",
    [principal, operation, key, digest, now],
  )
  return held?.format === "text" ? key : digest
}
