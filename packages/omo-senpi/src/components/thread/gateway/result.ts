import { threadToolFailure } from "../errors"
import type { ThreadOperationErrorCode as OperationCode } from "../operation-errors"
import type { GatewayEndpointKind } from "./adapter"
import type { DeliveryRow, DeliveryWait, GatewayDeliveryResult } from "./types"

/** The recovery steps of a not_steerable and a turn_conflict refusal: the gateway's and the relay texts' one wording. */
export const NOT_STEERABLE_NEXT = "Send with delivery auto or follow_up; a steer needs a running turn."
export const TURN_CONFLICT_NEXT =
  "Read the target again and retry with its current turn id, or send with delivery auto."

export const REFUSAL_CODES: Readonly<Record<string, { readonly code: OperationCode; readonly next: string }>> = {
  not_steerable: { code: "not_steerable", next: NOT_STEERABLE_NEXT },
  turn_conflict: { code: "turn_conflict", next: TURN_CONFLICT_NEXT },
  expired: {
    code: "not_resumable",
    next: "The target did not take the message within its lifetime; send it again if it still matters.",
  },
  sender_not_admitted: {
    code: "not_resumable",
    next: "The sending device is no longer admitted to this account; sign it in again, then send again.",
  },
  target_closed: {
    code: "not_resumable",
    next: "The thread was closed before it read this message; reopen it (tool.thread_create({ thread }) in an eval cell) and send again if it still matters.",
  },
  target_retired: {
    code: "target_retired",
    next: "The thread was retired (closed, or its seat taken over); send to the session that holds its role now.",
  },
  retracted: {
    code: "not_resumable",
    next: "Its sender withdrew it before its turn started; send it again if it still matters.",
  },
  superseded: {
    code: "not_resumable",
    next: "A newer message from the same sender with the same collapse_key replaced this one before the target read it; nothing to do.",
  },
}

/**
 * A delivery waiting on a hold or on the engine-turn cap says how it can move (contract row 30). The message is already
 * stored, so it is never sent again: an interrupted run is lifted by the guarded resume, a person's Stop only by that
 * person, and the engine-turn cap only by a person (senpi#7138), so a peer's resume of it is refused.
 */
export function waitWithNext(wait: DeliveryWait, thread: string): DeliveryWait {
  if (wait.kind === "hold")
    return {
      ...wait,
      next_action: `The message is stored and runs once the hold lifts: do not send it again. If the session's run was interrupted, resume it with tool.thread_create({ thread: "${thread}", resume: true }) in an eval cell; a person's Stop is released only by that person.`,
    }
  if (wait.kind === "engine_turn_cap")
    return {
      ...wait,
      next_action:
        "The message is stored and runs once a person lifts the engine-turn cap with their own message or Resume on that session: do not send it again, and do not resume it from another session (that is refused).",
    }
  return wait
}

/**
 * The receipt's delivery kind (FAP's names, #16509) for a turn the engine's admission answer proves: the engine and the
 * store say `started` or `steered`, a receipt says `new_turn` or `steer`.
 */
export function turnDeliveryKind(admission: "started" | "steered"): "new_turn" | "steer" {
  return admission === "started" ? "new_turn" : "steer"
}

/**
 * What a row the receiver admitted to its queue waits on, if anything: the engine-turn cap or the hold it was kept under,
 * or the approval its receiver was parked on.
 */
export function admittedWait(row: DeliveryRow): DeliveryWait | undefined {
  // A row here was sent and is received on this install, so the device its sender stamped (#13004) is the one the
  // receiver waits on (#13014); a row with no stamped device names none, so a replayed answer reads the same.
  const device = row.envelope.provenance?.device
  const where = device === undefined ? {} : { device }
  // senpi#7138: a `held` answer that named the engine-turn cap is kept behind that cap, which no hold release lifts.
  if (row.admission_kind === "held" && row.engine_turn_cap)
    return waitWithNext({ kind: "engine_turn_cap", ...row.engine_turn_cap, ...where }, row.target_durable_id)
  // An engine that keeps the delivery as a held notice (senpi#7014: a Stop, an interrupted run or a parent's hold) answers
  // `held`: the delivery waits on that hold, and the sender is told so instead of a bare queued.
  const waitKind = row.admission_kind === "held" ? "hold" : row.wait_kind
  return waitKind === null ? undefined : waitWithNext({ kind: waitKind, ...where }, row.target_durable_id)
}

export function resultFromRow(
  row: DeliveryRow,
  queuePosition: number,
  endpointKind: GatewayEndpointKind | null,
  deduplicated: boolean,
  offline: boolean,
  /** A woken session's own wait (#13037 A2.6, A2.11), read from the store: it is reported before the admission kind. */
  sessionWait?: DeliveryWait,
): GatewayDeliveryResult {
  // A follow-up's receipt names the turn it was promised (#15871) for as long as it waits.
  const promised = row.reserved_turn_epoch == null ? {} : { turn_id: String(row.reserved_turn_epoch) }
  const base = {
    kind: "ok" as const,
    thread_id: row.target_durable_id,
    delivery_id: row.delivery_id,
    message_seq: row.seq,
    effective_mode: row.mode_effective ?? row.mode_requested,
    endpoint_kind: endpointKind,
    deduplicated,
  }
  if (sessionWait !== undefined && (row.state === "queued" || row.state === "admitted"))
    return {
      ...base,
      delivery: {
        kind: "follow_up",
        queue_position: Math.max(queuePosition, 1),
        waiting_on: waitWithNext(sessionWait, row.target_durable_id),
        ...promised,
      },
    }
  if (row.state === "admitted" || row.state === "applied") {
    if (row.admission_kind === "started" || row.admission_kind === "steered") {
      return {
        ...base,
        delivery: { kind: turnDeliveryKind(row.admission_kind), turn_id: String(row.turn_epoch ?? 0) },
      }
    }
    const wait = admittedWait(row)
    const waiting: { readonly waiting_on?: DeliveryWait } = wait === undefined ? {} : { waiting_on: wait }
    return {
      ...base,
      delivery: { kind: "follow_up", queue_position: Math.max(queuePosition, 1), ...waiting, ...promised },
    }
  }
  if (row.state === "refused") {
    const mapped = REFUSAL_CODES[row.reason ?? ""] ?? {
      code: "internal_error" as const,
      next: "Call thread_list (tool.thread_list() in an eval cell) and check the target.",
    }
    return {
      kind: "error",
      error: threadToolFailure(
        mapped.code,
        `Delivery ${row.delivery_id} was refused: ${row.reason ?? "unknown"}.`,
        mapped.next,
        { delivery_id: row.delivery_id },
      ),
    }
  }
  if (row.state === "uncertain") {
    return {
      kind: "error",
      error: threadToolFailure(
        "idempotency_uncertain",
        `Delivery ${row.delivery_id} may or may not have reached the target.`,
        "Read the target transcript before deciding whether to send again.",
        { delivery_id: row.delivery_id },
      ),
    }
  }
  // A follow-up a live receiver holds in order names what the receiver waits on (#15871), as an admitted one does.
  const held = offline ? undefined : admittedWait(row)
  return {
    ...base,
    delivery: {
      kind: offline ? "queued_offline" : "follow_up",
      queue_position: Math.max(queuePosition, 1),
      // Nothing will wake this session on its own: name the reopen that drains the queue (#15249).
      ...(offline
        ? {
            next_action: {
              resume: "reopen" as const,
              tool: "thread_create" as const,
              thread: row.target_durable_id,
            },
          }
        : {}),
      ...(held === undefined ? {} : { waiting_on: held }),
      ...promised,
    },
  }
}
