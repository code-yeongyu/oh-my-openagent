import type { ThreadToolResult } from "../contracts"
import { refusal } from "../refusal-texts"
import { failure, failureResult } from "../tools/internals"
import { RECEIPT_RECOVERY_MAX_KEYS } from "./receipt-recovery"

// The receipt protocol's own answers (receipts.ts): fixed text, so a refusal before anything ran names no store error
// (non-disclosure, #14995) and a repeat answers the same sentence.

/** Every recovery slot is held: the call is refused before its admission, so no recoverable key is ever dropped. */
export const recoveryFullRefusal = (): ThreadToolResult =>
  failureResult(
    refusal(
      "control.receipt_recovery_full",
      { max_keys: String(RECEIPT_RECOVERY_MAX_KEYS) },
      { budget: "receipt_recovery", max_keys: RECEIPT_RECOVERY_MAX_KEYS },
    ),
  )

export const STORE_LOCKED: ThreadToolResult = failure(
  "overloaded",
  "The gateway store is locked by another process; nothing ran.",
  "Wait a few seconds, then retry the call.",
)

export const STORE_FAILED: ThreadToolResult = failure(
  "internal_error",
  "The gateway store could not record the call; nothing ran.",
  "Retry the call; if it keeps failing, check the gateway store.",
)

export const KEY_CONFLICT: ThreadToolResult = failure(
  "idempotency_conflict",
  "The idempotency key was already used with different arguments.",
  "Retry with a new idempotency_key.",
)

/** The key is held by a running call, or by one this instance could not settle (`note`): that call may have acted. */
export const keyBusy = (note: string | undefined): ThreadToolResult =>
  note !== undefined
    ? failure(
        "idempotency_uncertain",
        "The earlier operation may have been delivered.",
        "Read the target transcript before deciding whether to retry.",
        { error_note: note },
      )
    : failure(
        "idempotency_in_progress",
        "The same operation is already in progress.",
        "Wait for the earlier call to settle, then retry.",
      )
