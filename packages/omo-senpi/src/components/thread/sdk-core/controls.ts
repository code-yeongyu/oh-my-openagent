import { join } from "node:path"

import {
  parseThreadParams,
  threadToolParamSchemas,
  type ThreadCloseInput,
  type ThreadCreateInput,
  type ThreadInterruptInput,
  type ThreadRenameInput,
  type ThreadArchiveInput,
  type ThreadSetModelInput,
  type ThreadSetReasoningInput,
  type ThreadToolResult,
  type ThreadUnloadInput,
  ThreadUnloadParams,
  unknownKeys,
} from "../contracts"
import { resolve } from "../address"
import { createThread } from "../control/create"
import { handOverThreadOp, setThreadMetadataOp } from "../control/ledger-ops"
import { locateControl } from "../control/locate"
import {
  answered,
  interruptThread,
  NOT_LIVE,
  setModelOn,
  setThinkingLevelOn,
  unloadOptions,
  unloadThread,
} from "../control/operations"
import { closeLocated } from "../control/close-located"
import { controlWait, type ControlWait, waitRefusal } from "../control/control-wait"
import { controlIdentity } from "../control/port"
import { awaitPromptStart, FIRST_PROMPT_START_RESERVE_MS, FIRST_PROMPT_START_WAIT_MS } from "../control/prompt-start"
import { renameThread } from "../control/rename"
import { archiveThread } from "../tools/archive-ops"
import { sendToTarget } from "../sdk-send"
import { resumeAddress, ResumeStopped } from "../control/resume"
import { threadToolFailure } from "../errors"
import { locate } from "../sdk-send"
import { hostView } from "../tools/internals"
import { UNKNOWN_CALLER } from "../tools/ports"
import { callWait, type CallWaitOptions, waitWithinCallBudget } from "../../call-budget/call-deadline"
import { failureResult } from "../tools/internals"
import type { ThreadCoreContext } from "./context"
import type { Retrying } from "./keyed"

type ControlName =
  | "thread_create"
  | "thread_interrupt"
  | "thread_close"
  | "thread_rename"
  | "thread_set_model"
  | "thread_set_reasoning"
  | "thread_archive"
  | "thread_unload"
import { type Failure, fail } from "./failures"

// Each control's parameter schema: the tool's, and the SDK's unload, which no tool takes.
const SCHEMAS = { ...threadToolParamSchemas, thread_unload: ThreadUnloadParams } as const

type Scoped = { readonly all_scope?: boolean }

/** A resume its caller stopped before resume_session was written; only the omo SDK root passes a stop. */
type ResumeStoppedAnswer = { readonly kind: "stopped" }
const RESUME_STOPPED: ResumeStoppedAnswer = { kind: "stopped" }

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

/**
 * The session controls of the agent tools (thread_create, thread_interrupt, thread_close, thread_rename,
 * thread_set_model): the same arguments, bodies and results, on this device or another of the account. The SDK acts as
 * itself, never as a session, so `self` is `caller_context_missing` and a created thread records no creator.
 */
export function createControls(context: ThreadCoreContext) {
  const { options, principal, store, surface, pipeline, controls, view } = context
  // One session control as its tool runs it: the tool's parameter schema, the core's receipt book for its key
  // (sdk-core/keyed.ts), then its body; a control's typed refusal is data. The root call's wait options (slice T1b) bound
  // every port call of the body: a wait already lost answers before the receipt book admits anything, and the body runs
  // inside the deadline scope, so its remote commands are cut to what is left.
  function control<I>(
    name: ControlName,
    request: I,
    options: CallWaitOptions | undefined,
    body: (value: I, key: string, retrying: Retrying, wait: ControlWait) => Promise<ThreadToolResult>,
    /** Inputs the root passes beside the tool schema's own (create's prompt turn): its receipt is bound to them too. */
    beside?: Readonly<Record<string, unknown>>,
  ): Promise<ThreadToolResult> {
    return context.guard(async () => {
      const parsed = parseThreadParams(SCHEMAS[name], request)
      if (parsed.kind === "error") return parsed as ThreadToolResult
      const value = parsed.value as I & { readonly idempotency_key?: string }
      const wait = callWait(options, context.waitClock, context.late)
      const lost = wait.lost()
      if (lost !== undefined) return failureResult(waitRefusal(lost).failure)
      const waited = controlWait(wait)
      return await wait.scoped(() =>
        context.keyed(
          name,
          beside === undefined ? value : { ...value, ...beside },
          value.idempotency_key,
          (key, retrying) => body(value, key, retrying, waited),
        ),
      )
    })
  }
  async function located(address: string, allScope: boolean | undefined, wait: ControlWait) {
    return await locateControl(controls, await wait.read(view), address, allScope, UNKNOWN_CALLER, wait)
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
    ): Promise<ThreadToolResult | ResumeStoppedAnswer> =>
      context.guard(async () => {
        const parsed = parseThreadParams(threadToolParamSchemas.thread_create, { ...request, resume: true as const })
        if (parsed.kind === "error") return parsed as ThreadToolResult
        try {
          return await answered(() => resume(parsed.value as ThreadCreateInput, stop))
        } catch (error) {
          if (error instanceof ResumeStopped) return RESUME_STOPPED
          throw error
        }
      }),
    create: (request: ThreadCreateInput, first?: { readonly expected_turn_id?: string }) =>
      control(
        "thread_create",
        request,
        undefined,
        async (value, key, retrying) => {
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
            ...(first?.expected_turn_id === undefined ? {} : { promptTurn: first.expected_turn_id }),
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
        },
        first,
      ),
    interrupt: (request: ThreadInterruptInput, options?: CallWaitOptions) =>
      control("thread_interrupt", request, options, async (value, _key, _retrying, wait) => {
        const found = await located(value.thread, value.all_scope, wait)
        if (found.kind === "error") return found.result
        if (found.kind === "not_live") return NOT_LIVE
        return await interruptThread(found.control, value.turn_id)
      }),
    close: (request: ThreadCloseInput, options?: CallWaitOptions) =>
      control("thread_close", request, options, async (value, _key, _retrying, wait) => {
        // mine limits a close to the caller's own threads; a script acts as itself, opened none, and has no such set.
        if (value.mine === true) return MINE_WITHOUT_SESSION
        const found = await located(value.thread ?? "self", value.all_scope, wait)
        if (found.kind === "error") return found.result
        return await closeLocated(found, value, { sessions: join(context.options.agentDir, "sessions"), now: Date.now }, store)
      }),
    handOver: (request: Scoped & { readonly thread: string; readonly to: string }): Promise<ThreadToolResult> =>
      context.guard(
        async () =>
          unknownKeys(request, HAND_OVER_KEYS) ??
          missingText(request, ["thread", "to"]) ??
          handOverThreadOp(controls, await view(), request, UNKNOWN_CALLER),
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
    rename: (request: ThreadRenameInput, options?: CallWaitOptions) =>
      control("thread_rename", request, options, async (value, key, _retrying, wait) =>
        renameThread(controls, await wait.read(view), value, key, UNKNOWN_CALLER, wait),
      ),
    setModel: (request: ThreadSetModelInput, options?: CallWaitOptions) =>
      control("thread_set_model", request, options, async (value, _key, _retrying, wait) => {
        const found = await located(value.thread, value.all_scope, wait)
        if (found.kind === "error") return found.result
        if (found.kind === "not_live") return NOT_LIVE
        return await setModelOn(found.control, value.model, value.provider)
      }),
    setReasoning: (request: ThreadSetReasoningInput, options?: CallWaitOptions) =>
      control("thread_set_reasoning", request, options, async (value, _key, _retrying, wait) => {
        const found = await located(value.thread, value.all_scope, wait)
        if (found.kind === "error") return found.result
        if (found.kind === "not_live") return NOT_LIVE
        return await setThinkingLevelOn(found.control, value.level, value.scope)
      }),
    unload: (request: ThreadUnloadInput, options?: CallWaitOptions) =>
      control("thread_unload", request, options, async (value, _key, _retrying, wait) => {
        const found = await located(value.thread, value.all_scope, wait)
        if (found.kind === "error") return found.result
        // Nothing live holds it: it is already out of every host and stays resumable from its session file.
        if (found.kind === "not_live")
          return {
            kind: "ok",
            ...controlIdentity(found),
            unloaded: false,
            dropped_deliveries: [],
            dropped_user_messages: [],
          }
        return await unloadThread(found.control, unloadOptions(value))
      }),
    archive: (request: ThreadArchiveInput, options?: CallWaitOptions) =>
      control("thread_archive", request, options, async (value, _key, _retrying, wait) =>
        archiveThread(controls, await wait.read(view), value, UNKNOWN_CALLER, wait),
      ),
  }
}
