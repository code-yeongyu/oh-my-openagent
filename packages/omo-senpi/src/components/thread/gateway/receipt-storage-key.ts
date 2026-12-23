import { createHash } from "node:crypto"
import type { StoreContext } from "./store-ops"

export type StoredReceiptRow = {
  readonly args_hash: string
  readonly status: "prepared" | "completed" | "uncertain"
  readonly delivery_id: string | null
  readonly owner_instance: string
  readonly result: string | null
  readonly error_note: string | null
  readonly expires_at: number
}

export type ReceiptLookup = {
  /** Primary-key slot to update or insert under: a live legacy TEXT slot if present, otherwise the BLOB digest. */
  readonly storageKey: string | Uint8Array
  /** Live receipt row (`expires_at > now`), preferring BLOB over legacy TEXT when both are live. */
  readonly live: StoredReceiptRow | undefined
  /** True only when an expired BLOB digest row exists and must be deleted before inserting a fresh receipt. */
  readonly expiredBlob: boolean
}

/** BLOB and TEXT are distinct SQLite primary keys even when the caller supplies a hex digest as its own key. */
export const receiptDigest = (principal: string, operation: string, key: string) =>
  createHash("sha256")
    .update(principal + "\0" + operation + "\0" + key)
    .digest()

/**
 * Single-query receipt lookup under the caller's transaction/snapshot: hashes the key once and inspects both the
 * BLOB digest and legacy TEXT primary-key slots in one index lookup, ranking any live row first (`expires_at > now`)
 * and BLOB before TEXT within each tier so callers avoid redundant key-format probes and no-op expiry DELETEs.
 */
export function lookupReceipt(
  ctx: StoreContext,
  principal: string,
  operation: string,
  key: string,
  now: number,
): ReceiptLookup {
  const digest = receiptDigest(principal, operation, key)
  const found = ctx.sql.one(
    ["key_format", "args_hash", "status", "delivery_id", "owner_instance", "result", "error_note", "expires_at"],
    "SELECT typeof(idempotency_key) AS key_format, args_hash, status, delivery_id, owner_instance, result, error_note, expires_at FROM receipts WHERE principal = ? AND operation = ? AND idempotency_key IN (?, ?) ORDER BY (expires_at > ?) DESC, typeof(idempotency_key) LIMIT 1",
    [principal, operation, key, digest, now],
  )
  if (found === undefined) return { storageKey: digest, live: undefined, expiredBlob: false }
  const expiresAt = Number(found.expires_at)
  const isText = found.key_format === "text"
  if (expiresAt > now) {
    return {
      storageKey: isText ? key : digest,
      live: {
        args_hash: String(found.args_hash),
        status: found.status as StoredReceiptRow["status"],
        delivery_id: found.delivery_id === null ? null : String(found.delivery_id),
        owner_instance: String(found.owner_instance),
        result: found.result === null ? null : String(found.result),
        error_note: found.error_note === null ? null : String(found.error_note),
        expires_at: expiresAt,
      },
      expiredBlob: false,
    }
  }
  // Neither slot is live. ORDER BY typeof(idempotency_key) ranks 'blob' before 'text', so
  // key_format === 'text' proves no BLOB digest row exists at all.
  return { storageKey: digest, live: undefined, expiredBlob: !isText }
}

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
