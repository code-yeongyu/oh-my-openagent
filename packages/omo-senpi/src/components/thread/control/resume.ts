import type { Failed } from "../address/refusals"
import { threadToolFailure } from "../errors"
import { authenticateRpcHost, withRpcSocket, type RpcObject } from "@oh-my-opencode/senpi-task/rpc-socket-client"
import { fencedCommand } from "../attachment-fence"
import type { ThreadCreateInput, ThreadToolResult } from "../contracts"
import type { DeliveryTarget } from "../gateway/transport"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "../tools/ports"
import { sessionPort, targetSession } from "../tools/internals"
import { UNKNOWN_CALLER } from "../tools/ports"
import { holdFamily } from "../tools/row-liveness"

type RecordData = Readonly<Record<string, unknown>>
type Refusal =
  | "unsupported"
  | "identity_mismatch"
  | "stopped"
  | "resume_through_parent"
  | "not_paused"
  | "stale"
  | "engine_turn_cap"
  | "unrecognized_hold"
export type ResumeAnswer =
  | {
      readonly kind: "ok"
      readonly thread: string
      readonly resumed: true
      readonly turn_started: boolean
      readonly held_deliveries?: number | null
    }
  | { readonly kind: "error"; readonly error: ReturnType<typeof threadToolFailure> }

/**
 * A resume its caller's signal or deadline stopped. `sent` is true once the request it stopped was written: for
 * resume_session that means the resume may have landed, so only an unsent stop is a resume that changed nothing.
 */
export class ResumeStopped extends Error {
  constructor(readonly sent: boolean) {
    super("the resume was stopped by its caller")
  }
}

/** Runs one step of a resume unless `stop` has aborted; an abort while it runs answers at once and drops its result. */
export function untilStopped<T>(stop: AbortSignal | undefined, step: () => Promise<T>): Promise<T> {
  if (stop === undefined) return step()
  if (stop.aborted) return Promise.reject(new ResumeStopped(false))
  return new Promise<T>((resolve, reject) => {
    // Subscribed before the step starts, so an abort while it is being written is never missed.
    const abort = () => reject(new ResumeStopped(true))
    stop.addEventListener("abort", abort, { once: true })
    step()
      .then(resolve, reject)
      .finally(() => stop.removeEventListener("abort", abort))
  })
}

export async function resumeLocalSocket(
  socket: string,
  routing: string,
  durable: string,
  dial: Parameters<typeof withRpcSocket>[1]["connect"],
  secret: Uint8Array | undefined,
  keyRoot: () => string,
  stop?: AbortSignal,
): Promise<ResumeAnswer> {
  if (stop?.aborted) throw new ResumeStopped(false)
  return withRpcSocket(
    socket,
    { connect: dial, secret, timeoutMs: 10_000, readCommand: "resume_session" },
    async (request) => {
      const hello =
        secret === undefined
          ? await authenticateRpcHost(request, socket, keyRoot)
          : await request({ type: "get_protocol_info", observe: true })
      const info =
        hello.success === true && hello.data && typeof hello.data === "object" ? (hello.data as RpcObject) : {}
      if (!Array.isArray(info.capabilities) || !info.capabilities.includes("attach_session"))
        return denied(durable, "unsupported")
      return guardedResume(durable, info, (command) =>
        untilStopped(stop, async () => {
          const frame = { ...command, sessionId: routing }
          const reply = await fencedCommand(
            request,
            socket,
            frame,
            new Set(info.capabilities as unknown[]),
            durable,
            () => request(frame),
            { attached: true },
          )
          if (reply.success !== true || !reply.data || typeof reply.data !== "object")
            throw new Error("thread RPC request refused")
          return reply.data as RecordData
        }),
      )
    },
  )
}

function denied(thread: string, reason: Refusal): ResumeAnswer {
  const standing =
    reason === "stopped"
      ? { hold: "session_hold", release_by: "person" }
      : reason === "resume_through_parent"
        ? { hold: "inherited_hold", release_by: "parent" }
        : reason === "engine_turn_cap"
          ? { hold: "engine_turn_cap", release_by: "person" }
          : reason === "unrecognized_hold"
            ? { hold: "other", release_by: "owner" }
            : {}
  const next =
    reason === "stopped"
      ? "The person who stopped this session must resume it."
      : reason === "resume_through_parent"
        ? "Resume the owning run from its parent."
        : reason === "unsupported"
          ? "Update the holding engine to one that proves guarded resume support."
          : reason === "engine_turn_cap"
            ? "A person must resume this engine-turn cap."
            : reason === "unrecognized_hold"
              ? "Inspect the hold in the session; its owner must release it."
              : "Read the current session state before trying again."
  return {
    kind: "error",
    error: threadToolFailure(
      reason === "unsupported" ? "unsupported" : "not_resumable",
      `The session was not resumed (${reason}).`,
      next,
      { thread, reason, ...standing },
    ),
  }
}

/** Called after send authority and the live target have been resolved. All commands must use the same authenticated attachment. */
export async function guardedResume(
  thread: string,
  protocol: RecordData,
  request: (command: RecordData) => Promise<RecordData>,
): Promise<ResumeAnswer> {
  // `resume_session` alone predates unlessStopped. The newer row capability is sufficient proof;
  // never fall back to a bare resume or trust the version from a cached listing.
  const caps = protocol.capabilities
  if (!Array.isArray(caps) || !["session_row_hold", "resume_session"].every((cap) => caps.includes(cap)))
    return denied(thread, "unsupported")
  const state = await request({ type: "get_state" })
  if (state.sessionId !== thread) return denied(thread, "identity_mismatch")
  const pause = state.pause
  if (
    !pause ||
    typeof pause !== "object" ||
    !("records" in pause) ||
    !Array.isArray(pause.records) ||
    !("pauseSeq" in pause) ||
    typeof pause.pauseSeq !== "number" ||
    !Number.isSafeInteger(pause.pauseSeq) ||
    pause.pauseSeq < 0
  )
    return denied(thread, "unsupported")
  const holds = pause.records.map(holdFamily)
  if (holds.some((h) => h?.kind === "inherited_hold")) return denied(thread, "resume_through_parent")
  if (holds.some((h) => h?.key === "session_hold")) return denied(thread, "stopped")
  if (!holds.length) return denied(thread, state.engineTurnCap ? "engine_turn_cap" : "not_paused")
  const interrupted = holds.filter((h) => h?.key === "interrupted-run").length
  const unattended = holds.filter((h) => h?.key === "unattended").length
  // An unattended hold beside the interrupted run only records that nobody was attached when it stopped. The engine's
  // resume lifts every hold but a parent's (senpi EngineTurnHold.releaseAll), so this resume lifts that one too.
  if (state.paused !== true || interrupted !== 1 || unattended > 1 || holds.length !== interrupted + unattended)
    return denied(thread, "unrecognized_hold")
  let response: RecordData
  try {
    response = await request({ type: "resume_session", expectedSeq: pause.pauseSeq, unlessStopped: true })
  } catch (error) {
    // Stopped before the request was written: nothing changed, and the caller answers the stop itself.
    if (error instanceof ResumeStopped && !error.sent) throw error
    return {
      kind: "error",
      error: threadToolFailure(
        "idempotency_uncertain",
        "The host did not confirm the resume request.",
        "Read the session before retrying.",
        { thread, ...(error instanceof ResumeStopped ? { reason: "stopped_after_request" } : {}) },
      ),
    }
  }
  if (response.resumed === true && typeof response.turnStarted === "boolean")
    return { kind: "ok", thread, resumed: true, turn_started: response.turnStarted }
  switch (response.reason) {
    case "stale":
    case "stopped":
    case "not_paused":
    case "engine_turn_cap":
    case "resume_through_parent":
      return denied(thread, response.reason)
    default:
      return {
        kind: "error",
        error: threadToolFailure(
          "idempotency_uncertain",
          "The resume request did not return a recognized receipt.",
          "Read the session before retrying.",
          { thread },
        ),
      }
  }
}

export async function resumeAddress(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  input: ThreadCreateInput,
  caller: string,
  locate: () => Promise<DeliveryTarget | Failed>,
  /** The caller's signal and deadline (the omo SDK root's call options); a stop before the resume is written throws ResumeStopped. */
  stop?: AbortSignal,
): Promise<ThreadToolResult> {
  if (
    typeof input.thread !== "string" ||
    !input.thread.trim() ||
    Object.keys(input).some((k) => !["thread", "all_scope", "resume", "idempotency_key"].includes(k))
  )
    return {
      kind: "error",
      error: threadToolFailure(
        "invalid_arguments",
        "Resume requires one existing thread and no creation options.",
        "Pass thread and resume: true.",
      ),
    }
  if (caller === UNKNOWN_CALLER)
    return {
      kind: "error",
      error: threadToolFailure(
        "caller_context_missing",
        "Resume needs the calling principal.",
        "Retry with the caller's session context.",
      ),
    }
  const target = await untilStopped(stop, locate)
  if (target.kind === "error") return target
  const id = target.kind === "local" ? target.thread_id : target.row.durable_id
  if (!id) return denied(input.thread, "identity_mismatch")
  if (id === caller)
    return {
      kind: "error",
      error: threadToolFailure(
        "loop_detected",
        "A session cannot resume itself through a peer operation.",
        "Use the session's local resume action.",
      ),
    }
  if (target.kind === "remote")
    return {
      kind: "error",
      error: threadToolFailure(
        "unsupported",
        "Guard support for the target cannot be proven on this remote route.",
        "Resume on the holding device; no remote resume was sent.",
        { thread: id, reason: "guard_support_unproven", device: target.row.device },
      ),
    }
  const session = targetSession(current, id)
  if (!session || session.status === "closed") return denied(id, "not_paused")
  const port = sessionPort(options, session)
  if (!port.resumeGuarded) return denied(id, "unsupported")
  const result = await port.resumeGuarded(session.sessionId, id, stop)
  return result.kind === "ok"
    ? {
        ...result,
        held_deliveries: session.row_evidence?.kind === "held" ? session.row_evidence.hold.queue_depth : null,
      }
    : result
}
