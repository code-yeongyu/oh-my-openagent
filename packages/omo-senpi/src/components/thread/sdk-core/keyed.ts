import { randomUUID } from "node:crypto"

import type { ThreadToolResult } from "../contracts"
import { answered } from "../control/operations"
import { createReceipts, type Retrying } from "../control/receipt-book"
import type { ReceiptOperation } from "../control/receipts"
import { RetractStopped } from "../control/retract"
import type { GatewayStore } from "../gateway/store"
import type { UnexpectedPort } from "../../omo-sdk/unexpected-port"

/**
 * The thread core's one receipt book (control/receipts.ts, the protocol the tools run, #14995): every core call that takes
 * an `idempotency_key` admits, replays and settles through it, so a repeat under one key answers the first outcome and
 * acts once (#14951).
 */
export function createKeyed(
  store: GatewayStore,
  principal: string,
  now: () => number,
  onUnexpected: UnexpectedPort | undefined,
) {
  const receipts = createReceipts(store, now, onUnexpected)
  return async function keyed(
    operation: ReceiptOperation,
    value: unknown,
    key: string | undefined,
    body: (key: string, retrying: Retrying) => Promise<ThreadToolResult>,
  ): Promise<ThreadToolResult> {
    const named = key?.trim()
    const explicit = named !== undefined && named.length > 0
    const scope = { principal, operation, idempotency_key: explicit ? named : `call:${randomUUID()}` }
    const admission = await receipts.admit(scope, value)
    if (admission.kind === "answer") return admission.result
    let result: ThreadToolResult
    try {
      result = await answered(() => body(scope.idempotency_key, admission.retrying))
    } catch (error) {
      // A retract stopped before its refusal was written changed nothing: the key is free to run again.
      if (error instanceof RetractStopped) await receipts.abandon(scope, admission.retrying)
      else await receipts.fail(scope, error)
      throw error
    }
    await receipts.settle(scope, result, admission.retrying)
    return result
  }
}
