import { receiptStorageKey } from "./receipt-storage-key"
import { GATEWAY_RECEIPT_RETENTION_MS } from "./constants"
import { resultFromRow } from "./result"
import type { EnqueueOutcome, EnqueueRequest } from "./types"
import { type StoreContext, refused, selectRow, queuePosition, write, transaction } from "./store-ops"

type ReceiptRecord = {
  readonly args_hash: string
  readonly status: "prepared" | "completed" | "uncertain"
  readonly delivery_id: string | null
  readonly owner_instance: string
  readonly result: string | null
  readonly expires_at: number
}

export function selectReceipt(
  ctx: StoreContext,
  principal: string,
  key: string | Uint8Array,
): ReceiptRecord | undefined {
  const found = ctx.sql.one(
    ["args_hash", "status", "delivery_id", "owner_instance", "result", "expires_at"],
    "SELECT args_hash, status, delivery_id, owner_instance, result, expires_at FROM receipts WHERE principal = ? AND operation = 'deliver' AND idempotency_key = ?",
    [principal, key],
  )
  if (found === undefined) return undefined
  return {
    args_hash: String(found.args_hash),
    status: found.status as ReceiptRecord["status"],
    delivery_id: found.delivery_id === null ? null : String(found.delivery_id),
    owner_instance: String(found.owner_instance),
    result: found.result === null ? null : String(found.result),
    expires_at: Number(found.expires_at),
  }
}

type ReceiptRetry = Pick<EnqueueRequest, "now" | "sender_principal" | "endpoint_kind"> & {
  readonly receipt: Pick<EnqueueRequest["receipt"], "idempotency_key" | "args_hash">
}

/** How a retry under an existing delivery receipt is answered. */
export function classifyReceipt(ctx: StoreContext, request: ReceiptRetry, receipt: ReceiptRecord): EnqueueOutcome {
  if (receipt.args_hash !== request.receipt.args_hash) {
    return refused("idempotency_conflict", "The idempotency key was already used with different arguments.")
  }
  if (receipt.status === "completed" && receipt.result !== null)
    return { kind: "replay", result: JSON.parse(receipt.result) }
  // The row is read before the owner: a decided row proves the outcome whoever began the receipt,
  // including this process when both of its receipt writes failed (the receipt then stays prepared).
  const row = receipt.delivery_id === null ? undefined : selectRow(ctx, receipt.delivery_id)
  // A follow-up a live receiver holds behind the question it waits on is decided too: the receiver named the wait (#15871).
  const decided =
    row !== undefined &&
    (row.state === "admitted" ||
      row.state === "applied" ||
      row.state === "refused" ||
      (row.state === "queued" && row.wait_kind != null))
  if (receipt.status === "prepared" && !decided && receipt.owner_instance === ctx.config.instance_id) {
    return refused("idempotency_in_progress", "The same delivery is already in progress.")
  }
  if (receipt.status === "prepared" && decided) {
    // Lost ACK with proof: the target's row records the admission outcome, so the stored result
    // is rebuilt from it and the receipt completes - never a second send.
    const result = { ...resultFromRow(row, queuePosition(ctx, row), request.endpoint_kind, true, false) }
    write(
      ctx,
      "UPDATE receipts SET status = 'completed', result = ?, updated_at = ? WHERE principal = ? AND operation = 'deliver' AND idempotency_key = ?",
      [
        JSON.stringify(result),
        request.now,
        request.sender_principal,
        receiptStorageKey(ctx, request.sender_principal, "deliver", request.receipt.idempotency_key, request.now),
      ],
    )
    return { kind: "replay", result }
  }
  if (receipt.status === "prepared") {
    write(
      ctx,
      "UPDATE receipts SET status = 'uncertain', error_note = ?, updated_at = ? WHERE principal = ? AND operation = 'deliver' AND idempotency_key = ?",
      [
        "the sender lost the acknowledgement before the target admitted the delivery",
        request.now,
        request.sender_principal,
        receiptStorageKey(ctx, request.sender_principal, "deliver", request.receipt.idempotency_key, request.now),
      ],
    )
  }
  return refused(
    "idempotency_uncertain",
    "The earlier delivery may or may not reach the target; it is never sent twice.",
    {
      delivery_id: receipt.delivery_id,
      state: row?.state ?? null,
    },
  )
}

export function insertReceipt(ctx: StoreContext, request: EnqueueRequest, deliveryId: string, answer: unknown): void {
  write(
    ctx,
    "INSERT INTO receipts (principal, operation, idempotency_key, args_hash, status, delivery_id, owner_instance, result, created_at, updated_at, expires_at) VALUES (?, 'deliver', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      request.sender_principal,
      receiptStorageKey(ctx, request.sender_principal, "deliver", request.receipt.idempotency_key, request.now),
      request.receipt.args_hash,
      answer === undefined ? "prepared" : "completed",
      deliveryId,
      ctx.config.instance_id,
      answer === undefined ? null : JSON.stringify(answer),
      request.now,
      request.now,
      request.now + GATEWAY_RECEIPT_RETENTION_MS,
    ],
  )
}

export async function completeReceipt(
  ctx: StoreContext,
  request: {
    readonly now: number
    readonly principal: string
    readonly idempotency_key: string
    readonly result: unknown
  },
): Promise<boolean> {
  return await transaction(
    ctx,
    "complete_receipt",
    () =>
      write(
        ctx,
        "UPDATE receipts SET status = 'completed', result = ?, updated_at = ? WHERE principal = ? AND operation = 'deliver' AND idempotency_key = ? AND status = 'prepared' AND owner_instance = ?",
        [
          JSON.stringify(request.result),
          request.now,
          request.principal,
          receiptStorageKey(ctx, request.principal, "deliver", request.idempotency_key, request.now),
          ctx.config.instance_id,
        ],
      ) === 1,
  )
}

export async function abandonReceipt(
  ctx: StoreContext,
  request: {
    readonly now: number
    readonly principal: string
    readonly idempotency_key: string
    readonly error_note: string
  },
): Promise<boolean> {
  return await transaction(
    ctx,
    "abandon_receipt",
    () =>
      write(
        ctx,
        "UPDATE receipts SET status = 'uncertain', error_note = ?, updated_at = ? WHERE principal = ? AND operation = 'deliver' AND idempotency_key = ? AND status = 'prepared' AND owner_instance = ?",
        [
          request.error_note,
          request.now,
          request.principal,
          receiptStorageKey(ctx, request.principal, "deliver", request.idempotency_key, request.now),
          ctx.config.instance_id,
        ],
      ) === 1,
  )
}
