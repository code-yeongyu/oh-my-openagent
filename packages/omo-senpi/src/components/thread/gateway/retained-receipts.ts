import { receiptDigest } from "./receipt-storage-key"
import type { RelayDeliverySuccess } from "./transport"
import type { ReceiptOutcome } from "./types"
import { type StoreContext, transaction, write } from "./store-ops"

export type RemoteReceipt = { readonly idempotency_key: string; readonly result: RelayDeliverySuccess }
const REMOTE_SEND_OPERATION = "thread_send:remote"

function retainedReceipt(
  ctx: StoreContext,
  request: { readonly now: number; readonly principal: string; readonly delivery_id: string },
): (Omit<RemoteReceipt, "idempotency_key"> & { readonly slot: string | Uint8Array }) | null {
  const row = ctx.sql.one(
    ["idempotency_key", "result"],
    "SELECT idempotency_key, result FROM receipts WHERE principal = ? AND operation = ? AND status = 'completed' AND expires_at > ? AND json_valid(result) AND json_extract(result, '$.delivery_id') = ?",
    [request.principal, REMOTE_SEND_OPERATION, request.now, request.delivery_id],
  )
  return row === undefined
    ? null
    : {
        slot: row.idempotency_key as string | Uint8Array,
        result: JSON.parse(String(row.result)) as RelayDeliverySuccess,
      }
}

export function remoteReceipt(ctx: StoreContext, request: Parameters<typeof retainedReceipt>[1]): RemoteReceipt | null {
  const found = retainedReceipt(ctx, request)
  if (found === null) return null
  return {
    result: found.result,
    idempotency_key: typeof found.slot === "string" ? found.slot : Buffer.from(found.slot).toString("hex"),
  }
}

export type ReconcileRemoteReceiptRequest = {
  readonly now: number
  readonly principal: string
  readonly idempotency_key: string
  readonly delivery_id: string
  readonly target_durable_id: string
  readonly device: string
  readonly outcome: ReceiptOutcome
}

export async function reconcileRemoteReceipt(
  ctx: StoreContext,
  request: ReconcileRemoteReceiptRequest,
): Promise<ReceiptOutcome> {
  return await transaction(ctx, "reconcile_remote_receipt", () => {
    const prior = retainedReceipt(ctx, request)
    if (
      prior === null ||
      (typeof prior.slot === "string"
        ? prior.slot !== request.idempotency_key
        : Buffer.from(prior.slot).toString("hex") !== request.idempotency_key &&
          !receiptDigest(request.principal, REMOTE_SEND_OPERATION, request.idempotency_key).equals(prior.slot)) ||
      prior.result.device !== request.device ||
      prior.result.thread_id !== request.target_durable_id
    )
      return { kind: "outcome_unavailable" }
    const known = prior.result.outcome
    if (known?.kind === "applied" || known?.kind === "refused") return known
    write(
      ctx,
      "UPDATE receipts SET result = ?, updated_at = ? WHERE principal = ? AND operation = ? AND idempotency_key = ?",
      [
        JSON.stringify({ ...prior.result, outcome: request.outcome }),
        request.now,
        request.principal,
        REMOTE_SEND_OPERATION,
        prior.slot,
      ],
    )
    return request.outcome
  })
}
