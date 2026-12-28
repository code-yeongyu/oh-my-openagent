import { type ThreadToolFailure } from "../errors"
import type { BacklogTransferAnswer } from "../gateway/store-backlog-transfer"

/**
 * omo#15187: what the SDK's `backlog` takes. Every session is named by its durable id: a name is shared after a takeover.
 * Only a script or a person reaches this call (the omo SDK root refuses every other principal before it runs).
 */
export type BacklogRequest = {
  readonly thread: string
  /** Who the call is made for, as a label: it is recorded with the answer and authorises nothing. */
  readonly caller: string
  readonly action: "cancel" | "move"
  /** With `move`: the session the lines are queued on, in order. */
  readonly destination?: string
  readonly idempotency_key: string
}

export type BacklogResult =
  | ({ readonly kind: "ok"; readonly thread: string; readonly deduplicated: boolean } & BacklogTransferAnswer)
  | { readonly kind: "error"; readonly error: ThreadToolFailure }

export const BACKLOG_KEYS = ["thread", "caller", "action", "destination", "idempotency_key"] as const
