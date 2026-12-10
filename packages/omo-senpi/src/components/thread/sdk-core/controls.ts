import { THREAD_CLIENT_UNAVAILABLE } from "../errors"
import { thrown } from "./failures"
import { MINE_WITHOUT_SESSION } from "./failures"
import { join } from "node:path"
import { randomUUID } from "node:crypto"

import {
  parseThreadParams,
  threadToolParamSchemas,
  type ThreadCloseInput,
  type ThreadCreateInput,
  type ThreadInterruptInput,
  type ThreadRenameInput,
  type ThreadRetractInput,
  type ThreadSetModelInput,
  type ThreadToolResult,
  unknownKeys,
} from "../contracts"
import { resolve } from "../address"
import type { SdkCreateRequest } from "./session/first-prompt"
import { createThread } from "../control/create"
import { handOverThreadOp, setThreadMetadataOp } from "../control/ledger-ops"
import { locateControl } from "../control/locate"
import { answered, interruptThread, modelSwitchEffectId, NOT_LIVE } from "../control/operations"
import { setModelOn } from "../control/set-model-lazy"
import { RetractStopped, retractThread } from "../control/retract"
import { closeLocated, holderPort } from "../remote/lazy-ops"
import { awaitPromptStart, FIRST_PROMPT_START_RESERVE_MS, FIRST_PROMPT_START_WAIT_MS } from "../control/prompt-start"
import { createReceipts, type Retrying, withReceiptExpiry } from "../control/receipts"
import { renameThread } from "../control/rename"
import { resumeAddress, ResumeStopped } from "../control/resume"
import { locate, sendToTarget } from "../sdk-send"
import { BACKLOG_KEYS, type BacklogRequest } from "../tools/backlog-ops"
import { hostView } from "../tools/internals"
import { createScopeRefusal } from "../control/create-scope"
import { UNKNOWN_CALLER } from "../tools/ports"
import { waitWithinCallBudget } from "../../call-budget/call-deadline"
import type { ThreadCoreContext } from "./context"
import { type Failure, fail } from "./failures"

type Scoped = { readonly all_scope?: boolean }

/** A resume its caller stopped before resume_session was written; only the omo SDK root passes a stop. */
type StoppedAnswer = { readonly kind: "stopped" }
const STOPPED: StoppedAnswer = { kind: "stopped" }

const HAND_OVER_KEYS = ["thread", "to", "all_scope"] as const
const METADATA_KEYS = ["thread", "value", "all_scope"] as const

function missingText(request: Readonly<Record<string, unknown>>, fields: readonly string[]): Failure | undefined {
  const missing = fields.find((field) => typeof request[field] !== "string" || request[field] === "")
  return missing === undefined
    ? undefined
    : fail("invalid_arguments", `${missing} must be a non-empty string.`, `Pass ${missing}.`, { field: missing })
}

type ControlName =
  "thread_create" | "thread_interrupt" | "thread_retract" | "thread_close" | "thread_rename" | "thread_set_model"

/**
 * The session controls of the agent tools (thread_create, thread_interrupt, thread_close, thread_rename,
 * thread_set_model): the same arguments, bodies and results, on this device or another of the account. The SDK acts as
 * itself, never as a session, so `self` is `caller_context_missing` and a created thread records no creator.
 */
export function createControls(context: ThreadCoreContext) {
  const { options, principal, store, surface, pipeline, controls, view, host } = context
  // The key is honoured here, by the receipt protocol the tools run (#14995), so the SDK, the root and omo thread act once.
  const receipts = createReceipts(store, controls.now ?? store.now, options.onUnexpected)
  // One session control as its tool runs it: the tool's parameter schema, its receipt, then its body, a control's typed
  // refusal as data.
  function control<I extends { readonly idempotency_key?: string }>(
    name: ControlName,
    request: I,
    body: (value: I, key: string, retrying: Retrying) => Promise<ThreadToolResult>,
    receiptInput?: unknown,
  ): Promise<ThreadToolResult> {
    return context.guard(async () => {
      const parsed = parseThreadParams(threadToolParamSchemas[name], request)
      if (parsed.kind === "error") return parsed as ThreadToolResult
      const value = parsed.value as I
      const key = value.idempotency_key?.trim()
      const scope = {
        principal,
        operation: name,
        idempotency_key: key !== undefined && key.length > 0 ? key : `call:${randomUUID()}`,
      }
      // A key the caller named is the caller's contract for RECEIPT_HORIZON_MS: its answers carry when it expires.
      const named = key !== undefined && key.length > 0
      const admission = await receipts.admit(scope, receiptInput ?? value, { explicit: named })
      if (admission.kind === "answer") return admission.result
      let result: ThreadToolResult
      try {
        result = await answered(() => body(value, scope.idempotency_key, admission.retrying))
      } catch (error) {
        // A retract stopped before its refusal was written changed nothing: the key is free to run again.
        if (error instanceof RetractStopped) await receipts.abandon(scope, admission.retrying)
        else await receipts.fail(scope, error)
        throw error
      }
      await receipts.settle(scope, result, admission.retrying)
      return named ? withReceiptExpiry(result, admission.expires_at) : result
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
    create: async (request: SdkCreateRequest) => {
      const client = await import("#omo-thread-session-runtime").then(
        ({ threadOperations }) => threadOperations,
        () => undefined,
      )
      if (!client) return thrown(new Error(THREAD_CLIENT_UNAVAILABLE))
      const prepared = client.prepareCreate(request)
      if ("failure" in prepared) return Promise.resolve(prepared.failure)
      return control(
        "thread_create",
        prepared.value,
        async (value, key, retrying) => {
          // The root's create takes no resume; the thread facade routes thread_create's resume form to `resume`.
          if (value.resume !== undefined)
            return fail(
              "invalid_arguments",
              "resume applies only to a resume.",
              "Resume through the thread SDK's resume({ thread }), or create without it.",
            )
          if (value.all_scope === false) return createScopeRefusal()
          return createThread(controls, await view(), value, {
            first: prepared.first,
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
        },
        prepared.receiptInput,
      )
    },
    interrupt: (request: ThreadInterruptInput) =>
      control("thread_interrupt", request, async (value) => {
        const found = await located(value.thread, value.all_scope)
        if (found.kind === "error") return found.result
        if (found.kind === "not_live") return NOT_LIVE
        return await interruptThread(found.control, value.turn_id)
      }),
    // FAP thread_retract (#15871): the tool's body, so the SDK and the tool withdraw the same queued follow-up the same way.
    // `stop` is the omo SDK root's signal and deadline: one that fires before the refusal is written answers `stopped`.
    retract: async (request: ThreadRetractInput, stop?: AbortSignal): Promise<ThreadToolResult | StoppedAnswer> => {
      try {
        return await control("thread_retract", request, async (value) =>
          retractThread(controls, await view(), value, UNKNOWN_CALLER, principal, stop),
        )
      } catch (error) {
        if (error instanceof RetractStopped) return STOPPED
        throw error
      }
    },
    close: (request: ThreadCloseInput) =>
      control("thread_close", request, async (value) => {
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
      context.guard(
        async () =>
          unknownKeys(request, BACKLOG_KEYS) ??
          (
            await import("#omo-thread-session-runtime")
              .then(({ threadOperations }) => threadOperations)
              .catch(() => {
                throw new Error(THREAD_CLIENT_UNAVAILABLE)
              })
          ).transferBacklog(controls, await view(), principal, request),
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
    rename: (request: ThreadRenameInput) =>
      control("thread_rename", request, async (value, key) =>
        renameThread(controls, await view(), value, key, UNKNOWN_CALLER),
      ),
    setModel: (request: ThreadSetModelInput) =>
      control("thread_set_model", request, async (value) => {
        const found = await located(value.thread, value.all_scope)
        if (found.kind === "error") return found.result
        if (found.kind === "not_live") return NOT_LIVE
        // #14939: the key is the switch's effect id, so a repeat under it is answered from the holder's effect ledger.
        return await setModelOn(
          found.control,
          value.model,
          value.provider,
          value.reasoning,
          value.idempotency_key === undefined
            ? {}
            : { effectId: modelSwitchEffectId(principal, value.idempotency_key) },
        )
      }),
  }
}
