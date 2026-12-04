import {
  THREAD_TAIL_MAX_ITEMS,
  type ThreadReadInput,
  type ThreadToolResult,
  type ThreadWaitOutcome,
} from "../contracts"
import { failure } from "./internals"

/**
 * A first read takes the newest entries of the trailing window (`limit`, default 60) that fit the budget; a read that
 * carries a cursor pages from it (a first read's cursor names the older part of that window, and carries the window).
 * `from_start` is a forward page from the first entry, whose cursor continues forward. Tail mode ignores the cursor, so
 * following next_cursor in tail mode returned the same slice again.
 */
export function readWindow(value: ThreadReadInput): {
  mode: "tail" | "page"
  max_bytes?: number
  cursor?: string
  tail_items?: number
} {
  return {
    mode: value.cursor === undefined && value.from_start !== true ? "tail" : "page",
    max_bytes: value.max_bytes,
    cursor: value.cursor,
    ...(value.limit === undefined ? {} : { tail_items: Math.min(value.limit, THREAD_TAIL_MAX_ITEMS) }),
  }
}

/** `limit` and `from_start` choose the first read's window; a cursor already names one, and they exclude each other. */
export function conflictingWindow(value: ThreadReadInput): ThreadToolResult | undefined {
  const [field, other] =
    value.from_start === true && value.cursor !== undefined
      ? ["from_start", "cursor"]
      : value.from_start === true && value.limit !== undefined
        ? ["from_start", "limit"]
        : value.limit !== undefined && value.cursor !== undefined
          ? ["limit", "cursor"]
          : []
  if (field === undefined) return undefined
  return failure(
    "invalid_arguments",
    `${field} cannot be combined with ${other}. Nothing was read.`,
    other === "cursor"
      ? `Pass ${field} on the first read only; follow next_cursor alone after it.`
      : "Pass from_start to read from the first message, or limit to widen the newest window, not both.",
    { field, conflicts_with: other },
  )
}

/** A receipt read (delivery_id) has no messages, so a window field on it is refused rather than dropped (#15073). */
export function receiptWindowRefusal(value: object): ThreadToolResult | undefined {
  const field = (["limit", "from_start", "cursor", "wait_ms", "max_bytes"] as const).find(
    (name) => (value as Record<string, unknown>)[name] !== undefined,
  )
  if (field === undefined) return undefined
  return failure(
    "invalid_arguments",
    `${field} shapes a transcript read, and delivery_id reads one delivery's receipt, which has no messages. Nothing was done.`,
    `Read the receipt with thread and delivery_id only, or read the transcript without delivery_id.`,
    { field, conflicts_with: "delivery_id" },
  )
}

/** `wait_ms: 0` reads at once, and the answer's wait says no wait ran (#15073). */
export const NOT_WAITED: ThreadWaitOutcome = { outcome: "not_waited", status: "wait_ms_zero", waited_ms: 0 }

/** A `limit` over the ceiling reads the ceiling, and the answer says so (#15146). */
export function withReduced(result: ThreadToolResult, value: ThreadReadInput): ThreadToolResult {
  if (result.kind !== "ok" || value.limit === undefined || value.limit <= THREAD_TAIL_MAX_ITEMS) return result
  return { ...result, reduced: { limit: { requested: value.limit, used: THREAD_TAIL_MAX_ITEMS } } }
}
