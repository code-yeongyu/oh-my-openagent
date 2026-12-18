import { Type } from "typebox"
import {
  DEFAULT_THREAD_DELIVERY,
  REMOTE_GRACEFUL_MAX_WAIT_MS,
  THINKING_LEVELS,
  THREAD_MESSAGE_MAX_BYTES,
  THREAD_READ_DEFAULT_BYTES,
  THREAD_READ_MAX_BYTES,
  THREAD_SUMMARY_MAX_LENGTH,
  THREAD_TAIL_DEFAULT_ITEMS,
  THREAD_TAIL_MAX_ITEMS,
} from "./constants"

export {
  DEFAULT_THREAD_DELIVERY,
  REMOTE_GRACEFUL_MAX_WAIT_MS,
  THINKING_LEVELS,
  THREAD_MESSAGE_MAX_BYTES,
  THREAD_READ_DEFAULT_BYTES,
  THREAD_READ_MAX_BYTES,
  THREAD_SUMMARY_MAX_LENGTH,
  THREAD_TAIL_DEFAULT_ITEMS,
  THREAD_TAIL_MAX_ITEMS,
}

export const ThreadAddress = Type.String({
  description:
    "Recipient thread: the thread value of a thread_list row (tool.thread_list() in an eval cell) or of any thread tool result, an alias, or a unique name. A name shared by several threads returns ambiguous_target with candidates. self addresses the caller's own session.",
})

/** A call budget, in milliseconds, never a request to wait for a reply. */
export const DeadlineMs = Type.Optional(
  Type.Integer({ minimum: 1, maximum: 2147483647, description: "Milliseconds before the call times out." }),
)

export const AllScope = Type.Optional(
  Type.Boolean({
    description:
      "Address threads in every workspace on this machine instead of only the caller's workspace; left unset, an exact id from another workspace returns scope_denied.",
  }),
)

export const IdempotencyKey = Type.Optional(
  Type.String({
    description:
      "Caller-chosen key that makes a retried call return the earlier result instead of repeating the side effect; reusing the key with different arguments returns idempotency_conflict.",
  }),
)

export const CollapseKey = Type.Optional(
  Type.String({
    minLength: 1,
    maxLength: 200,
    description:
      "Caller-chosen key for a repeating message (an alert re-sent each minute): a send replaces this sender's earlier message with the same key that the target has not taken yet, and is answered deduplicated and collapsed: true with the earlier delivery_id when the target already holds that one (this text is then not delivered), so one key never leaves more than one undelivered message. Reaches sessions on this device only.",
  }),
)

export const ExpectedTurnId = Type.Optional(
  Type.String({
    description:
      "Turn id the steer applies to; required with delivery steer, and a changed active turn returns turn_conflict with the message held undelivered.",
  }),
)

export const Summary = Type.Optional(
  Type.String({
    maxLength: THREAD_SUMMARY_MAX_LENGTH,
    description: "One-line preview shown to the caller when the completion notice arrives.",
  }),
)

export const Message = Type.String({
  maxLength: THREAD_MESSAGE_MAX_BYTES,
  description: `Instruction to deliver to the target thread; longer than ${THREAD_MESSAGE_MAX_BYTES} UTF-8 bytes returns message_too_large.`,
})

// Spelled out, not mapped from THINKING_LEVELS: a mapped array loses the literal types, and the level's static type then
// reads as never wherever a parsed level is passed on (setThinkingLevelOn).
export const thinkingLevel = (description: string) =>
  Type.Union(
    [
      Type.Literal("off"),
      Type.Literal("minimal"),
      Type.Literal("low"),
      Type.Literal("medium"),
      Type.Literal("high"),
      Type.Literal("xhigh"),
      Type.Literal("max"),
    ],
    { description },
  )

// R6: an enum instead of a boolean because delivery has three plausible states.
export const ThreadDeliveryMode = Type.Union([Type.Literal("auto"), Type.Literal("steer"), Type.Literal("follow_up")], {
  default: DEFAULT_THREAD_DELIVERY,
  description:
    "Omitted: auto. auto steers the running turn when one is active and starts a new turn otherwise; steer requires expected_turn_id and becomes turn_conflict when the active turn changed; follow_up queues the message behind the running turn (pass it only when the message must wait for that turn to end). Also accepted as mode.",
})

export const ThreadSetReasoningParams = Type.Object({
  thread: ThreadAddress,
  reasoning: thinkingLevel(
    "Thinking level to apply; a level the thread's active model cannot run returns thinking_level_unsupported with the supported list and leaves the thread unchanged.",
  ),
  scope: Type.Optional(
    Type.Union([Type.Literal("session"), Type.Literal("turn")], {
      description:
        "session (default) or turn; either changes only this thread's level and never the level the device remembers for the model.",
    }),
  ),
  all_scope: AllScope,
  idempotency_key: IdempotencyKey,
})
