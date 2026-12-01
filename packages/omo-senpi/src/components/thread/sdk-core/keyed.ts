import { randomUUID } from "node:crypto"

import type { ThreadToolResult } from "../contracts"
import { answered } from "../control/operations"
import { createReceipts, type Retrying, runKeyed } from "../control/receipt-book"
import type { ReceiptOperation } from "../control/receipts"
import type { GatewayStore } from "../gateway/store"
import { failure } from "../tools/internals"
import type { UnexpectedPort } from "../../omo-sdk/unexpected-port"

/** A call its caller stopped before anything that changes state was written; only the omo SDK root passes a stop. */
export type StoppedAnswer = { readonly kind: "stopped" }
export const STOPPED: StoppedAnswer = { kind: "stopped" }

/**
 * When the receipt of a call made under the caller's own `idempotency_key` expires (ISO time): until then a repeat under
 * that key answers this result again and acts no second time (control/receipts.ts `RECEIPT_HORIZON_MS`, #14951). The
 * SDK's projection of a keyed control (`expiry`); the tool's answer is the persisted thread contract without it.
 */
export type ReceiptExpiry = { readonly receipt_expires_at?: string }

// The operations whose registry rows declare that projection (rows/threads.json `projection`), so the SDK's answer and
// its row agree. A control still in unresolved.json declares none until its row is cleared (its descriptor may not move
// under the gap), and retract's row, built before the projection came back, declares none; reads never project it.
const EXPIRY_PROJECTED: ReadonlySet<ReceiptOperation> = new Set([
  "thread_interrupt",
  "thread_set_model",
  "thread_unload",
])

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
  ): Promise<ThreadToolResult & ReceiptExpiry>
  async function keyed(
    operation: ReceiptOperation,
    value: unknown,
    key: string | undefined,
    body: (key: string, retrying: Retrying) => Promise<ThreadToolResult>,
    options: KeyedOptions,
  ): Promise<(ThreadToolResult & ReceiptExpiry) | StoppedAnswer>
  async function keyed(
    operation: ReceiptOperation,
    value: unknown,
    key: string | undefined,
    body: (key: string, retrying: Retrying) => Promise<ThreadToolResult>,
    options: KeyedOptions = {},
  ): Promise<(ThreadToolResult & ReceiptExpiry) | StoppedAnswer> {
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
    // A key the caller named is the caller's contract for RECEIPT_HORIZON_MS: its answers carry when it expires.
    return EXPIRY_PROJECTED.has(operation) && explicit && outcome.expires_at !== undefined
      ? { ...outcome.result, receipt_expires_at: new Date(outcome.expires_at).toISOString() }
      : outcome.result
  }
  /**
   * A core call that takes no idempotency_key and holds no receipt, under the same call scope and stop as `keyed`
   * (threads.release, #15974): a stop before its write left answers `stopped`, one after it idempotency_uncertain.
   */
  async function stoppable<T extends { readonly kind: string }>(
    stop: AbortSignal | undefined,
    body: () => Promise<T>,
  ): Promise<T | Extract<ThreadToolResult, { readonly kind: "error" }> | StoppedAnswer> {
    if (stop === undefined) return await body()
    if (stop.aborted) return STOPPED
    const outcome = await runKeyed(
      {
        receipts,
        // Read only by a receipted run; this one is not.
        scope: { principal, operation: "thread_unload", idempotency_key: `call:${randomUUID()}` },
        value: undefined,
        receipted: false,
        read: false,
        signal: stop,
      },
      async (step) => {
        step.started()
        return (await body()) as unknown as ThreadToolResult
      },
    )
    if (outcome.kind === "not_started") return STOPPED
    if (outcome.kind === "stopped_after_dispatch")
      return sentThenStopped(stop) as Extract<ThreadToolResult, { readonly kind: "error" }>
    if (outcome.kind === "failed") throw outcome.error
    return outcome.result as unknown as T
  }
  return Object.assign(keyed, { stoppable })
}
