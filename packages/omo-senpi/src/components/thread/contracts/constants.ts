// Pure runtime constants shared across thread tools, the remote module, and the `omo remote` CLI.
// Kept free of `typebox` so callers that only need these values do not pull TypeBox into their bundles.

export const THREAD_MESSAGE_MAX_BYTES = 32768
export const THREAD_SUMMARY_MAX_LENGTH = 200
export const THREAD_READ_DEFAULT_BYTES = 131072
export const THREAD_READ_MAX_BYTES = 1048576
/** The newest messages a read without a cursor takes as its window (#15146). */
export const THREAD_TAIL_DEFAULT_ITEMS = 60
export { THREAD_TAIL_MAX_ITEMS } from "../../../../../omo-native/bin/lib/thread-read-cursor.js"

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const

/**
 * The delivery mode of every send that names none: the thread tools (thread_send, thread_create's first prompt,
 * thread_handoff), the thread SDK, `omo thread send` and `omo remote send|open`. `auto` steers a running turn and starts
 * one on an idle session, so an omitted mode never queues behind the receiver's turn; follow_up is only ever asked for.
 */
export const DEFAULT_THREAD_DELIVERY = "auto" as const

/**
 * The longest drain a graceful close of a thread on another device can wait for: its record waits 45 s for the holder's
 * answer (`remote/port/device-service.ts` SEND_WAIT_MS), less the answer's reserve. A longer drain would outlive that
 * wait and end as an untyped lost reply while the holder still drains (omo#14324 review M1).
 */
export const REMOTE_GRACEFUL_MAX_WAIT_MS = 35_000
