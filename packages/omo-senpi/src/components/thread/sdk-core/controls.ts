import { join } from "node:path"
import { randomUUID } from "node:crypto"

import {
  parseThreadParams,
  threadToolParamSchemas,
  type ThreadCloseInput,
  type ThreadCreateInput,
  type ThreadInterruptInput,
  type ThreadRenameInput,
  type ThreadSetModelInput,
  type ThreadSetReasoningInput,
  type ThreadArchiveInput,
  type ThreadToolResult,
  type ThreadUnloadInput,
  ThreadUnloadParams,
  unknownKeys,
} from "../contracts"
import { resolve } from "../address"
import { createThread } from "../control/create"
import { handOverThreadOp, setThreadMetadataOp } from "../control/ledger-ops"
import { locateControl } from "../control/locate"
import { answered, interruptThread, NOT_LIVE, setModelOn } from "../control/operations"
import { setThreadReasoning, unloadThread } from "../control/located-bodies"
import { closeLocated, holderPort } from "../remote/lazy-ops"
import { awaitPromptStart, FIRST_PROMPT_START_RESERVE_MS, FIRST_PROMPT_START_WAIT_MS } from "../control/prompt-start"
import { runKeyed } from "../control/keyed-run"
import { createReceipts, type Retrying } from "../control/receipts"
import { renameThread } from "../control/rename"
import { resumeAddress, ResumeStopped } from "../control/resume"
import { threadToolFailure } from "../errors"
import { archiveThread } from "../tools/archive-ops"
import { locate, sendToTarget } from "../sdk-send"
import { BACKLOG_KEYS, transferBacklog, type BacklogRequest } from "../tools/backlog-ops"
import { failure, hostView } from "../tools/internals"
import { UNKNOWN_CALLER } from "../tools/ports"
import { waitWithinCallBudget } from "../../call-budget/call-deadline"
import type { ThreadCoreContext } from "./context"
import { type Failure, fail } from "./failures"

type Scoped = { readonly all_scope?: boolean }

/** A call its caller stopped before anything that changes state was written; only the omo SDK root passes a stop. */
type StoppedAnswer = { readonly kind: "stopped" }
const STOPPED: StoppedAnswer = { kind: "stopped" }

/**
 * A control the root's signal or deadline stopped after its write left this device (design 4.4, amendment 23): it may
 * have acted, so the call answers that, never that it stopped. Its key stays held until the write settles and then
 * answers what it did (`runKeyed` `stopped_after_dispatch`).
 */
function sentThenStopped(stop: AbortSignal | undefined): ThreadToolResult {
  const timedOut = stop?.reason instanceof DOMException && stop.reason.name === "TimeoutError"
  return failure(
    "idempotency_uncertain",
    timedOut
      ? "The call passed its deadline_ms after the control was sent; it may have acted."
      : "The call was cancelled after the control was sent; it may have acted.",
    "Read the thread before repeating; a repeat under the same idempotency_key answers what this call did once it settles.",
    { reason: timedOut ? "timeout" : "cancelled", phase: "sent" },
  )
}

const MINE_WITHOUT_SESSION: ThreadToolResult = {
  kind: "error",
  error: threadToolFailure(
    "caller_context_missing",
    "mine closes only threads the calling session opened, and a script is no session, so it has opened none.",
    "Close the thread without mine, or close it with mine from the session that opened it (tool.thread_close() in an eval cell).",
    { field: "mine" },
  ),
}

const HAND_OVER_KEYS = ["thread", "to", "all_scope"] as const
const METADATA_KEYS = ["thread", "value", "all_scope"] as const

function missingText(request: Readonly<Record<string, unknown>>, fields: readonly string[]): Failure | undefined {
  const missing = fields.find((field) => typeof request[field] !== "string" || request[field] === "")
  return missing === undefined
    ? undefined
    : fail("invalid_arguments", `${missing} must be a non-empty string.`, `Pass ${missing}.`, { field: missing })
}

type ControlName =
  | "thread_create"
  | "thread_interrupt"
  | "thread_close"
  | "thread_rename"
  | "thread_set_model"
  | "thread_set_reasoning"
  | "thread_archive"
  | "thread_unload"

// Each control's parameter schema: the tool's, and the SDK's unload, which no tool takes.
const SCHEMAS = { ...threadToolParamSchemas, thread_unload: ThreadUnloadParams } as const

/**
 * The session controls of the agent tools (thread_create, thread_interrupt, thread_close, thread_rename,
 * thread_set_model): the same arguments, bodies and results, on this device or another of the account. The SDK acts as
 * itself, never as a session, so `self` is `caller_context_missing` and a created thread records no creator.
 */
export function createControls(context: ThreadCoreContext) {
  const { options, principal, store, surface, pipeline, controls, view, host } = context
  // The key is honoured here, by the receipt protocol the tools run (#14995), so the SDK, the root and omo thread act once.
  const receipts = createReceipts(store, controls.now ?? store.now, options.onUnexpected)
  // One session control as its tool runs it: the tool's parameter schema, the one receipt protocol (`runKeyed`), then its
  // body, a control's typed refusal as data. `stop` is the omo SDK root's signal and deadline (contract/cancellation.ts):
  // a stop before the control's write answers `stopped` (nothing changed), one after it `idempotency_uncertain`.
  function control<I extends { readonly idempotency_key?: string }>(
    name: ControlName,
    request: I,
    stop: AbortSignal | undefined,
    body: (value: I, key: string, retrying: Retrying) => Promise<ThreadToolResult>,
  ): Promise<ThreadToolResult | StoppedAnswer> {
    return context.guard(async () => {
      if (stop?.aborted === true) return STOPPED
      const parsed = parseThreadParams(SCHEMAS[name], request)
      if (parsed.kind === "error") return parsed as ThreadToolResult
      const value = parsed.value as I
      const key = value.idempotency_key?.trim()
      const idempotency_key = key !== undefined && key.length > 0 ? key : `call:${randomUUID()}`
      const scope = { principal, operation: name, idempotency_key }
      const outcome = await runKeyed(
        { receipts, scope, value, receipted: true, read: false, ...(stop === undefined ? {} : { signal: stop }) },
        async (step) => {
          step.started()
          return await answered(() => body(value, scope.idempotency_key, step.retrying))
        },
      )
      if (outcome.kind === "not_started") return STOPPED
      if (outcome.kind === "stopped_after_dispatch") return sentThenStopped(stop)
      if (outcome.kind === "failed") throw outcome.error
      return outcome.result
    })
  }
  async function located(address: string, allScope: boolean | undefined) {
    return await locateControl(controls, await view(), address, allScope, UNKNOWN_CALLER)
  }
  // Contract row 30: the guarded resume of an interrupted run, addressed as a send is; a remote row is refused.
  async function resume(value: ThreadCreateInput, stop: AbortSignal | undefined): Promise<ThreadToolResult> {
    const current = await hostView(surface, { offline: true })
    return resumeAddress(
      controls,
      current,
      value,
      principal,
      () =>
        locate(
          controls,
          resolve,
          current,
          value.thread ?? "",
          value.all_scope,
          { kind: "operator", uid: options.uid, user: options.user },
          "exact",
        ),
      stop,
    )
  }
  return {
    /**
     * `stop` is the omo SDK root's signal and deadline: a stop before resume_session was written answers `stopped`
     * (nothing changed), which the root answers cancelled or timeout; one after it is idempotency_uncertain.
     */
    resume: (
      request: Scoped & { readonly thread: string; readonly resume?: true },
      stop?: AbortSignal,
    ): Promise<ThreadToolResult | StoppedAnswer> =>
      context.guard(async () => {
        const parsed = parseThreadParams(threadToolParamSchemas.thread_create, { ...request, resume: true as const })
        if (parsed.kind === "error") return parsed as ThreadToolResult
        try {
          return await answered(() => resume(parsed.value as ThreadCreateInput, stop))
        } catch (error) {
          if (error instanceof ResumeStopped) return STOPPED
          throw error
        }
      }),
    create: (request: ThreadCreateInput) =>
      control("thread_create", request, undefined, async (value, key, retrying) => {
        // The root's create takes no resume; the thread facade routes thread_create's resume form to `resume`.
        if (value.resume !== undefined || value.all_scope !== undefined)
          return fail(
            "invalid_arguments",
            "resume and all_scope apply only to a resume.",
            "Resume through the thread SDK's resume({ thread }), or create without them.",
          )
        return createThread(controls, await view(), value, {
          operationId: key,
          callerId: UNKNOWN_CALLER,
          retrying,
          view,
          deliverPrompt: async (current, target, send, key) => {
            // The script created the thread, so its first prompt carries the creator's authority (#14045), as the tool's does,
            // and goes the way every send of this SDK goes: on another device as the person's own prompt (#15006).
            const sent = await sendToTarget(
              controls,
              pipeline,
              current,
              target,
              send,
              key,
              { kind: "operator", uid: options.uid, user: options.user },
              send,
              { authority: "creator" },
            )
            if (sent.kind === "error") return { kind: "error", error: sent.error }
            const { thread_id, ...facts } = sent
            return { ...facts, thread: thread_id } as ThreadToolResult
          },
          awaitPromptStart: (deliveryId) =>
            awaitPromptStart(
              store,
              deliveryId,
              waitWithinCallBudget(
                options.firstPromptWaitMs ?? FIRST_PROMPT_START_WAIT_MS,
                FIRST_PROMPT_START_RESERVE_MS,
              ),
            ),
        })
      }),
    interrupt: (request: ThreadInterruptInput, stop?: AbortSignal) =>
      control("thread_interrupt", request, stop, async (value) => {
        const found = await located(value.thread, value.all_scope)
        if (found.kind === "error") return found.result
        if (found.kind === "not_live") return NOT_LIVE
        return await interruptThread(found.control, value.turn_id)
      }),
    close: (request: ThreadCloseInput, stop?: AbortSignal) =>
      control("thread_close", request, stop, async (value) => {
        // mine limits a close to the caller's own threads; a script acts as itself, opened none, and has no such set.
        if (value.mine === true) return MINE_WITHOUT_SESSION
        const found = await located(value.thread ?? "self", value.all_scope)
        if (found.kind === "error") return found.result
        const remote = options.remote
        return await closeLocated(
          found,
          value,
          {
            sessions: join(options.agentDir, "sessions"),
            now: Date.now,
            ...(remote === undefined ? {} : { holder: holderPort(remote) }),
            ...(host.retireSession === undefined ? {} : { engine: host.retireSession }),
          },
          store,
        )
      }),
    handOver: (request: Scoped & { readonly thread: string; readonly to: string }): Promise<ThreadToolResult> =>
      context.guard(
        async () =>
          unknownKeys(request, HAND_OVER_KEYS) ??
          missingText(request, ["thread", "to"]) ??
          handOverThreadOp(controls, await view(), request, UNKNOWN_CALLER),
      ),
    // omo#15187: cancels or moves an unloaded session's pending deliveries in the gateway store, never loading it.
    backlog: (request: BacklogRequest) =>
      guarded(
        async () => unknownKeys(request, BACKLOG_KEYS) ?? transferBacklog(controls, await view(), principal, request),
      ),
    setMetadata: (request: Scoped & { readonly thread: string; readonly value: unknown }): Promise<ThreadToolResult> =>
      context.guard(
        async () =>
          unknownKeys(request, METADATA_KEYS) ??
          missingText(request, ["thread"]) ??
          ("value" in request
            ? setThreadMetadataOp(controls, await view(), request, UNKNOWN_CALLER)
            : fail("invalid_arguments", "value is required.", "Pass value (any JSON value).", { field: "value" })),
      ),
    rename: (request: ThreadRenameInput, stop?: AbortSignal) =>
      control("thread_rename", request, stop, async (value, key) =>
        renameThread(controls, await view(), value, key, UNKNOWN_CALLER),
      ),
    setModel: (request: ThreadSetModelInput, stop?: AbortSignal) =>
      control("thread_set_model", request, stop, async (value) => {
        const found = await located(value.thread, value.all_scope)
        if (found.kind === "error") return found.result
        if (found.kind === "not_live") return NOT_LIVE
        return await setModelOn(found.control, value.model, value.provider)
      }),
    // The thread tools' own bodies (omo#14943 D2): thread_set_reasoning's and thread_archive's, and the SDK's unload.
    setReasoning: (request: ThreadSetReasoningInput, stop?: AbortSignal) =>
      control("thread_set_reasoning", request, stop, async (value) =>
        setThreadReasoning(controls, await view(), value, UNKNOWN_CALLER),
      ),
    archive: (request: ThreadArchiveInput, stop?: AbortSignal) =>
      control("thread_archive", request, stop, async (value) =>
        archiveThread(controls, await view(), value, UNKNOWN_CALLER),
      ),
    unload: (request: ThreadUnloadInput, stop?: AbortSignal) =>
      control("thread_unload", request, stop, async (value) =>
        unloadThread(controls, await view(), value, UNKNOWN_CALLER),
      ),
  }
}
