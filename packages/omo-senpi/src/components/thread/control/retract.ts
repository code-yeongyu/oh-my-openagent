import type { ThreadRetractInput, ThreadToolResult } from "../contracts"
import { principalOf } from "../address/principal"
import { resolve } from "../address/lazy"
import type { GatewayStore } from "../gateway/store"
import type { DeliveryRow } from "../gateway/types"
import { failure, sendBookFor } from "../tools/internals"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "../tools/ports"
import { unacted } from "./unacted"

export type RetractStatus = "queued" | "running" | "completed" | "canceled"

/** The caller's signal or deadline fired before the refusal was written: nothing was withdrawn. */
export class RetractStopped extends Error {}

function statusOf(row: DeliveryRow): RetractStatus {
  switch (row.state) {
    case "queued":
      return "queued"
    case "admitting":
    case "admitted":
    case "uncertain":
      return "running"
    case "applied":
      return "completed"
    case "refused":
      return "canceled"
  }
}

/**
 * Withdraws a follow-up that has not started its turn (#15871, FAP `thread_retract`). The retract and the receiver's
 * drain take a queued row by the same claim (`refuseQueued` refuses only a row still queued), so exactly one of them
 * gets it: a turn that started first answers `too_late` with its status. Only the follow-up's own sender (`sender`, the
 * row's sender principal: `session:<durable id>` or `cli:<uid>`) may withdraw it.
 */
export async function retractQueuedTurn(
  store: Pick<GatewayStore, "list" | "refuseQueued" | "deliveryView" | "now">,
  thread: string,
  turnId: string,
  sender: string,
  stop?: AbortSignal,
): Promise<ThreadToolResult> {
  const rows = await store.list({ target_durable_id: thread })
  const row = rows.find(
    (candidate) => candidate.reserved_turn_epoch != null && String(candidate.reserved_turn_epoch) === turnId,
  )
  // FAP: a steer joined the running turn, so there is no queued turn to withdraw; interrupting that turn is the remedy.
  if (row === undefined && rows.some((c) => c.admission_kind === "steered" && String(c.turn_epoch) === turnId))
    return failure(
      "invalid_arguments",
      `Turn ${turnId} of thread ${thread} is a steer, not a queued turn.`,
      "A steer goes into the running turn: interrupt that turn instead (tool.thread_interrupt({ thread, turn_id }) in an eval cell).",
      { thread, turn_id: turnId, reason: "steer_not_retractable" },
    )
  if (row === undefined)
    return failure(
      "not_found",
      `Thread ${thread} holds no follow-up promised turn ${turnId}.`,
      "Read the thread (tool.thread_read() in an eval cell): queued_turns lists the turns that can still be withdrawn.",
      { thread, turn_id: turnId },
    )
  if (row.sender !== sender)
    return failure(
      "scope_denied",
      `Turn ${turnId} of thread ${thread} was queued by another sender; only its sender can withdraw it.`,
      "Ask the session that sent it to withdraw it, or interrupt the turn once it starts.",
      { thread, turn_id: turnId, reason: "not_sender" },
    )
  const answer = (retracted: boolean, latest: DeliveryRow) =>
    ({
      kind: "ok",
      thread,
      turn_id: turnId,
      retracted,
      reason: retracted ? "retracted" : "too_late",
      status: statusOf(latest),
    }) as ThreadToolResult
  if (stop?.aborted === true) throw new RetractStopped()
  if (await store.refuseQueued({ now: store.now(), delivery_id: row.delivery_id, reason: "retracted" }))
    return answer(true, { ...row, state: "refused" })
  const latest = (await store.deliveryView(row.delivery_id))?.row ?? row
  return answer(latest.state === "refused" && latest.reason === "retracted", latest)
}

/** The tool's body: the thread is resolved as a control resolves it, without needing it online (a follow-up waits for an offline thread too). */
export async function retractThread(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  value: ThreadRetractInput,
  callerId: string,
  /** The caller's sender principal, as its own sends recorded it; undefined for a session with no known id. */
  sender: string | undefined,
  stop?: AbortSignal,
): Promise<ThreadToolResult> {
  if (sender === undefined)
    return unacted(
      failure(
        "caller_context_missing",
        "A retract needs the calling session's durable id: only a follow-up's sender can withdraw it.",
        "Retry from a session that passes its execution context.",
      ),
    )
  const resolved = await resolve(
    { remote: options.remote, workspace: options.callerWorkspaceRoot(), book: sendBookFor(options, current) },
    value.thread,
    { operation: "control", principal: principalOf(callerId), scope: { all_scope: value.all_scope }, probe: true },
  )
  if (resolved.kind === "error") return unacted({ kind: "error", error: resolved })
  if (resolved.holder.kind === "device")
    return unacted(
      failure(
        "unsupported",
        "Withdrawing a follow-up from a thread on another device is not offered yet: its queue lives on that device.",
        "Interrupt the turn once it starts (tool.thread_interrupt({ thread, turn_id }) in an eval cell), or retract it from that device.",
        { reason: "retract_remote_unsupported", thread: value.thread },
      ),
    )
  return await retractQueuedTurn(options.store, resolved.id, value.turn_id, sender, stop)
}
