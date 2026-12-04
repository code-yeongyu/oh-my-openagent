import type { CodeEntry } from "./code-entry"

const THREADS_ONLY = /* @__PURE__ */ Object.freeze(["threads"] as const)

export const THREAD_CODES = {
  alias_taken: {
    namespaces: THREADS_ONLY,
    next_action: "Choose another alias, or clear it from its holder (details.holder) first.",
  },
  caller_context_missing: {
    namespaces: THREADS_ONLY,
    next_action: "Name the thread: self is an address only a session can use.",
  },
  chain_count_limit: {
    namespaces: THREADS_ONLY,
    next_action: "End the chain; it is longer than the delivery chain limit.",
  },
  cursor_invalid: {
    namespaces: THREADS_ONLY,
    next_action: "Read again without a cursor, or with the next_cursor a read answered.",
  },
  cursor_stale: {
    namespaces: THREADS_ONLY,
    next_action: "Read again without a cursor; the transcript moved past it.",
  },
  delivered_unconfirmed: {
    namespaces: THREADS_ONLY,
    next_action: "It may have run or may still run; call threads.read with delivery_id before sending again.",
  },
  device_offline: {
    namespaces: THREADS_ONLY,
    next_action: "Call devices.list; retry once the device is online.",
  },
  gateway_schema_too_new: {
    namespaces: THREADS_ONLY,
    next_action: "Update omo (install.update), restart this session, then retry.",
  },
  host_error: {
    namespaces: THREADS_ONLY,
    next_action: "It may have run; read the session's current state before resending.",
  },
  host_not_answering: {
    namespaces: THREADS_ONLY,
    next_action: "Call devices.list to see whether the device is online, then retry.",
  },
  idempotency_in_progress: {
    namespaces: THREADS_ONLY,
    next_action: "Wait, then repeat the call with the same idempotency_key for its stored result.",
  },
  idempotency_uncertain: {
    namespaces: THREADS_ONLY,
    next_action: "Read the target's current state before repeating; it may have run.",
  },
  loop_detected: {
    namespaces: THREADS_ONLY,
    next_action: "Stop the exchange; the same delivery is circling between threads.",
  },
  message_too_large: {
    namespaces: THREADS_ONLY,
    next_action: "Send less in one call.",
  },
  metadata_too_large: {
    namespaces: THREADS_ONLY,
    next_action:
      "Store a value of at most 4096 bytes as JSON (details.limit) and keep the rest in a file the thread can read; nothing was created or changed.",
  },
  model_ambiguous: {
    namespaces: THREADS_ONLY,
    next_action: "Pick one model from details.candidates, or pass provider.",
  },
  model_not_found: {
    namespaces: THREADS_ONLY,
    next_action: "Pick a model from details.available and call it again.",
  },
  name_conflict: {
    namespaces: THREADS_ONLY,
    next_action: "Choose another name, or address the thread that holds it.",
  },
  no_transport: {
    namespaces: THREADS_ONLY,
    next_action: "Call deviceService.status to see why this device has no relay transport, then retry.",
  },
  not_creator: {
    namespaces: THREADS_ONLY,
    next_action:
      "Only the thread's opener (its created_by in threads.list) can do this; act without mine, or from the thread that opened it.",
  },
  not_resumable: {
    namespaces: THREADS_ONLY,
    next_action: "Call threads.get for the thread's state; open it again with threads.create before controlling it.",
  },
  target_retired: {
    namespaces: THREADS_ONLY,
    next_action:
      "Send to the session that holds its role now (details.successor); reopen it with threads.create({ thread }) only if it must run again.",
  },
  not_steerable: {
    namespaces: THREADS_ONLY,
    next_action: "Send with delivery auto or follow_up instead of steer.",
  },
  overloaded: {
    namespaces: THREADS_ONLY,
    next_action: "Retry after a short wait.",
  },
  pair_loop_guard: {
    namespaces: THREADS_ONLY,
    next_action: "This is a send loop; send to this target again after details.retry_after_ms.",
  },
  partial_commit: {
    namespaces: THREADS_ONLY,
    next_action: "Read details.partial for what was done, then call it again for the rest.",
  },
  queue_full: {
    namespaces: THREADS_ONLY,
    next_action: "Wait for the target to read its queue (threads.wait), then send again.",
  },
  thinking_level_unsupported: {
    namespaces: THREADS_ONLY,
    next_action: "Pick a level from details.supported.",
  },
  transport_expired: {
    namespaces: THREADS_ONLY,
    next_action: "It may have run; read the session's current state before resending.",
  },
  turn_active: {
    namespaces: THREADS_ONLY,
    next_action: "Wait for the turn with threads.wait, or pass the input that interrupts it, then retry.",
  },
  turn_conflict: {
    namespaces: THREADS_ONLY,
    next_action: "Call threads.get for the active turn, then retry with that expected_turn_id.",
  },
  unconfirmed: {
    namespaces: THREADS_ONLY,
    next_action: "It may have run; read the session's current state before resending.",
  },
  undelivered: {
    namespaces: THREADS_ONLY,
    next_action: "Nothing ran; resend with a new idempotency_key.",
  },
} as const satisfies Readonly<Record<string, CodeEntry>>
