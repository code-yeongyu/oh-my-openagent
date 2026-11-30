import { randomUUID } from "node:crypto"

import type { ThreadToolResult } from "../contracts"
import { runKeyed } from "../control/keyed-run"
import { answered } from "../control/operations"
import { createReceipts, type ReceiptOperation, type Retrying } from "../control/receipts"
import type { GatewayStore } from "../gateway/store"
import { failure } from "../tools/internals"
import type { UnexpectedPort } from "../../omo-sdk/unexpected-port"

/** A call its caller stopped before anything that changes state was written; only the omo SDK root passes a stop. */
export type StoppedAnswer = { readonly kind: "stopped" }
export const STOPPED: StoppedAnswer = { kind: "stopped" }

export type KeyedOptions = {
  /** A read is admitted before it runs and owns its result once started; a control is admitted at its first write. */
  readonly read?: boolean
  /** The omo SDK root's signal and deadline (contract/cancellation.ts). */
  readonly stop?: AbortSignal
}

/**
 * A control the root's signal or deadline stopped after its write left this device (design 4.4, amendment 23): it may
 * have acted, so the call answers that, never that it stopped. Its key stays held until the write settles and then
 * answers what it did (`runKeyed` `stopped_after_dispatch`).
 */
function sentThenStopped(stop: AbortSignal | undefined): ThreadToolResult {
  const timedOut = stop?.reason instanceof DOMException && stop.reason.name === "TimeoutError"
  return failure(
    "idempotency_uncertain",
    timedOut
      ? "The call passed its deadline_ms after the control was sent; it may have acted."
      : "The call was cancelled after the control was sent; it may have acted.",
    "Read the thread before repeating; a repeat under the same idempotency_key answers what this call did once it settles.",
    { reason: timedOut ? "timeout" : "cancelled", phase: "sent" },
  )
}

/**
 * The thread core's one keyed path (control/receipts.ts, the protocol the tools run through `runKeyed`, #14995): every
 * core call that takes an `idempotency_key` admits, replays and settles through it, so a repeat under one key answers the
 * first outcome and acts once (#14951). A stop before anything was written answers `stopped`.
 */
export function createKeyed(
  store: GatewayStore,
  principal: string,
  now: () => number,
  onUnexpected: UnexpectedPort | undefined,
) {
  const receipts = createReceipts(store, now, onUnexpected)
  async function keyed(
    operation: ReceiptOperation,
    value: unknown,
    key: string | undefined,
    body: (key: string, retrying: Retrying) => Promise<ThreadToolResult>,
    options?: Omit<KeyedOptions, "stop">,
  ): Promise<ThreadToolResult>
  async function keyed(
    operation: ReceiptOperation,
    value: unknown,
    key: string | undefined,
    body: (key: string, retrying: Retrying) => Promise<ThreadToolResult>,
    options: KeyedOptions,
  ): Promise<ThreadToolResult | StoppedAnswer>
  async function keyed(
    operation: ReceiptOperation,
    value: unknown,
    key: string | undefined,
    body: (key: string, retrying: Retrying) => Promise<ThreadToolResult>,
    options: KeyedOptions = {},
  ): Promise<ThreadToolResult | StoppedAnswer> {
    const { stop } = options
    if (stop?.aborted === true) return STOPPED
    const named = key?.trim()
    const explicit = named !== undefined && named.length > 0
    const scope = { principal, operation, idempotency_key: explicit ? named : `call:${randomUUID()}` }
    const outcome = await runKeyed(
      {
        receipts,
        scope,
        value,
        receipted: true,
        read: options.read === true,
        ...(stop === undefined ? {} : { signal: stop }),
      },
      async (step) => {
        step.started()
        return await answered(() => body(scope.idempotency_key, step.retrying))
      },
    )
    if (outcome.kind === "not_started") return STOPPED
    if (outcome.kind === "stopped_after_dispatch") return sentThenStopped(stop)
    if (outcome.kind === "failed") throw outcome.error
    return outcome.result
  }
  return keyed
}
