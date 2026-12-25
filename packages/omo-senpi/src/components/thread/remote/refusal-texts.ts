import { NOT_STEERABLE_NEXT, TURN_CONFLICT_NEXT } from "../gateway/result"
import type { RefusalText } from "../refusal-texts"

const LIST_ALL = "Call thread_list with all_scope (tool.thread_list({{ all_scope: true }}) in an eval cell)"
const ADDRESS_ANOTHER = "Address another thread."
const IDEMPOTENCY_UNCERTAIN = "The earlier operation may have been delivered."
const READ_BEFORE_RESEND = "Read the thread before deciding whether to send again."
const RETRY_SAME_KEY = "Retry with the same idempotency_key; a repeat of this delivery is never delivered twice."
const UNKNOWN_ADMISSION = "Device {device} accepted the message but answered an unknown admission ({kind})."
const PAIR_LOOP_UNCOUNTED =
  "Device {device} held this send back: this device sent that session its whole burst; it was not delivered."
const PAIR_LOOP_WAIT =
  "This looks like a send loop between these two sessions; wait before sending to that session again."
const HELD_STEER_ENDED =
  "Turn {turn} of {session} on device {device} ended while that session's open draft held the steer; it was not delivered."
// The gateway's own steer refusals (gateway/result.ts): a relayed steer answers the same code and recovery step.

/**
 * The relay transport's refusal templates (relay.*), composed into the one registry (`refusal-texts.ts`). Each is the
 * sentence `relay-transport.ts` answered before it moved here, byte for byte (`refusal-texts.golden.test.ts`); where the
 * code was computed (a steer refusal), there is one template per code. The pair loop guard's counted sentences are slots
 * filled by `pairLoopGuardMessage` / `pairLoopGuardNextAction`, shared with the same-device send.
 */
export const RELAY_TEXTS = {
  // #15004: b's host routed no key to a live-listed thread and b did not say it stopped there; nothing was dispatched.
  "relay.busy_host": {
    code: "overloaded",
    message:
      "Device {device} did not route {thread} just now (route_unlisted), and nothing shows it stopped there: the device is busy, not gone. Nothing was sent.",
    next_action:
      "Retry after details.retry_after_ms under the same idempotency_key, or give up on that device for now: nothing was sent, so a retry delivers once.",
  },
  "relay.state_read_lost": {
    code: "idempotency_uncertain",
    message:
      "Device {device} lost its answer to the state read before sending ({reason}); this call sent no record, but an earlier send to it may have arrived unconfirmed.",
    next_action: "Read the thread (tool.thread_read({{ thread }}) in an eval cell) before sending the message again.",
  },
  "relay.wake_session_gone": {
    code: "not_found",
    message: "Device {device} holds no session file for that id.",
    next_action: `${LIST_ALL}.`,
  },
  "relay.wake_ambiguous_session": {
    code: "ambiguous_target",
    message: "Device {device} holds more than one session file with that id; none was picked.",
    next_action: "Address another thread, or resolve the duplicate on that device.",
  },
  "relay.wake_not_wakeable": {
    code: "not_resumable",
    message: "Device {device} cannot wake that session ({reason}).",
    next_action: ADDRESS_ANOTHER,
  },
  // The refusal is of the sending device, not of the session: another thread on that device fails the same way, so
  // pointing elsewhere cannot help (#15276).
  "relay.wake_sender_not_admitted": {
    code: "not_resumable",
    message: "Device {device} cannot wake that session ({reason}).",
    next_action: "Send from the machine that holds the thread, or ask the owner of {device} to admit this one.",
  },
  "relay.wake_queue_full": {
    code: "queue_full",
    message: "The session on device {device} has a full backlog.",
    next_action: "Retry later.",
  },
  "relay.wake_overloaded": {
    code: "overloaded",
    message: "Device {device} is waking too many sessions now.",
    next_action: "Retry after the given delay.",
  },
  "relay.wake_pair_loop_guard": { code: "pair_loop_guard", message: "{guard}", next_action: "{guard_next}" },
  "relay.wake_pair_loop_guard_no_retry": { code: "pair_loop_guard", message: "{guard}", next_action: PAIR_LOOP_WAIT },
  "relay.wake_pair_loop_guard_no_window": {
    code: "pair_loop_guard",
    message: PAIR_LOOP_UNCOUNTED,
    next_action: "{guard_next}",
  },
  "relay.wake_pair_loop_guard_bare": {
    code: "pair_loop_guard",
    message: PAIR_LOOP_UNCOUNTED,
    next_action: PAIR_LOOP_WAIT,
  },
  "relay.wake_limit_reached": {
    code: "overloaded",
    message: "The session on device {device} reached its limit of unattended wakes; the message stays queued there.",
    next_action: "Wait for a person to use that session.",
  },
  "relay.wake_no_process": {
    code: "device_unavailable",
    message: "No omo process on device {device} can take the message now.",
    next_action: "Start omo once on that device, then retry.",
  },
  "relay.wake_unsupported": {
    code: "unsupported",
    message: "Device {device} cannot wake a session that is not running.",
    next_action: "Update omo on that device.",
  },
  "relay.wake_refused": {
    code: "unsupported",
    message: "Device {device} refused the message ({reason}).",
    next_action: ADDRESS_ANOTHER,
  },
  "relay.wake_refused_unrecognised": {
    code: "unsupported",
    message: "Device {device} refused the message (unrecognised reason).",
    next_action: ADDRESS_ANOTHER,
  },
  "relay.held_steer_ended_turn_conflict": {
    code: "turn_conflict",
    message: HELD_STEER_ENDED,
    next_action: TURN_CONFLICT_NEXT,
  },
  "relay.held_steer_ended_not_steerable": {
    code: "not_steerable",
    message: HELD_STEER_ENDED,
    next_action: NOT_STEERABLE_NEXT,
  },
  "relay.idempotency_conflict": {
    code: "idempotency_conflict",
    message: "The idempotency key was already used with different arguments.",
    next_action: "Retry with a new idempotency_key.",
  },
  "relay.idempotency_uncertain": {
    code: "idempotency_uncertain",
    message: IDEMPOTENCY_UNCERTAIN,
    next_action: "Read the target transcript before deciding whether to retry.",
  },
  "relay.idempotency_in_progress": {
    code: "idempotency_in_progress",
    message: "The same operation is already in progress.",
    next_action: "Wait for the earlier call to settle, then retry.",
  },
  "relay.no_session_file": {
    code: "not_found",
    message: "Device {device} holds no session file for {thread}.",
    next_action: `${LIST_ALL}.`,
  },
  "relay.no_running_owner": {
    code: "not_resumable",
    message: "No running owner for {thread} on device {device}.",
    next_action: "Open the thread on that device before sending.",
  },
  "relay.reopen_no_row": {
    code: "internal_error",
    message: "Reopening {thread} on device {device} answered no row.",
    next_action: "Retry the send.",
  },
  "relay.running_key_unlocated": {
    code: "not_resumable",
    message: "Device {device} runs {thread}, but the key it runs under cannot be found there ({reason}).",
    next_action: `${LIST_ALL}, then send again.`,
  },
  "relay.steer_not_running": {
    code: "turn_conflict",
    message: "{thread} on device {device} is not running, so no turn of it can be steered.",
    next_action: TURN_CONFLICT_NEXT,
  },
  "relay.steer_refused_turn_conflict": {
    code: "turn_conflict",
    message: "A steer to {session} on device {device} was refused: turn_conflict.",
    next_action: TURN_CONFLICT_NEXT,
  },
  "relay.steer_refused_not_steerable": {
    code: "not_steerable",
    message: "A steer to {session} on device {device} was refused: not_steerable.",
    next_action: NOT_STEERABLE_NEXT,
  },
  "relay.admit_unsupported": {
    code: "unsupported",
    message:
      "Device {device} runs an engine without admit_external_message ({reason}); a peer message cannot be delivered there as a delivery.",
    next_action: "Update omo and senpi on that device, then retry.",
  },
  "relay.steer_turn_ended": {
    code: "turn_conflict",
    message: "Turn {turn} is no longer the running turn of {session} on device {device}.",
    next_action: TURN_CONFLICT_NEXT,
  },
  "relay.unknown_admission": {
    code: "idempotency_uncertain",
    message: UNKNOWN_ADMISSION,
    next_action: READ_BEFORE_RESEND,
  },
  "relay.wake_delivery_uncertain": {
    code: "idempotency_uncertain",
    message:
      "Delivery {delivery} to device {device} may still be delivered when that device wakes the session ({reason}).",
    next_action: RETRY_SAME_KEY,
  },
  "relay.wake_unknown_admission": {
    code: "idempotency_uncertain",
    message: UNKNOWN_ADMISSION,
    next_action: RETRY_SAME_KEY,
  },
  "relay.prompt_steer_refused_not_steerable": {
    code: "not_steerable",
    message: "A steer to {session} was refused: not_steerable.",
    next_action: NOT_STEERABLE_NEXT,
  },
  "relay.prompt_steer_refused_turn_conflict": {
    code: "turn_conflict",
    message: "A steer to {session} was refused: turn_conflict.",
    next_action: TURN_CONFLICT_NEXT,
  },
  "relay.prompt_turn_unconfirmed": {
    code: "turn_conflict",
    message: "Turn {turn} of {session} cannot be confirmed on device {device}.",
    next_action: TURN_CONFLICT_NEXT,
  },
  "relay.prompt_turn_mismatch": {
    code: "turn_conflict",
    message: "Turn {turn} is not the running turn of {session} on device {device}.",
    next_action: TURN_CONFLICT_NEXT,
  },
  "relay.prompt_wait_unreported": {
    code: "idempotency_uncertain",
    message: "Device {device} accepted the message but did not report where it waits.",
    next_action: READ_BEFORE_RESEND,
  },
  "relay.cli_sender": {
    code: "unsupported",
    message:
      "A command-line sender cannot reach a session on device {device}: the engine admits a command-line delivery only from its own machine.",
    next_action: "Use omo remote send {device}/{session} instead.",
  },
  "relay.turn_not_a_turn": {
    code: "turn_conflict",
    message: "Turn {turn} is not a turn of the target session.",
    next_action: "Read the target again and steer with the turn_id a started or steered result returned.",
  },
  "relay.collapse_key_unsupported": {
    code: "unsupported",
    message: "collapse_key reaches sessions on this device only; the delivery to device {device} was not sent.",
    next_action: "Send without collapse_key, or send from the device that holds the thread.",
  },
  "relay.steer_needs_turn": {
    code: "invalid_arguments",
    message: "A steer needs expected_turn_id (the target's current turn_epoch).",
    next_action: "Fix the arguments and send again.",
  },
  // #15887: an engine refusal of a command, by what the reason names. Only an older build there is told to update omo.
  "relay.engine_outdated": {
    code: "unsupported",
    message: "Device {device} refused the command ({reason}).",
    next_action: "Update omo on that device, or address a thread on this device.",
  },
  "relay.engine_no_credentials": {
    code: "prompt_not_started",
    message:
      "Device {device} refused the command ({reason}): the session there has no model credential it can use, so nothing ran.",
    next_action:
      "Sign in to a model provider on device {device}, or set that session's model to one whose provider is signed in there, then send again; or address another thread.",
  },
  "relay.engine_refused": {
    code: "unsupported",
    message: "Device {device} refused the command ({reason}).",
    next_action: "Act on that reason on device {device}, or address another thread.",
  },
  "relay.caller_context_missing": {
    code: "caller_context_missing",
    message: "A gateway send needs the calling session's durable id.",
    next_action: "Retry from a session that passes its execution context.",
  },
} as const satisfies Readonly<Record<`relay.${string}`, RefusalText>>
