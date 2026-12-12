import { reportUnexpected } from "../../../omo-sdk/unexpected-port"
import { operatorSendArgs } from "../send"
import { inSendResultOrder } from "../../contracts/send-result-order"
import { sentThreadLink } from "../../tools/send-link"
import { prepareCreate, type SdkCreateRequest } from "./first-prompt"
import { listAcross } from "../../remote/lazy-ops"
import { listInView, type CoreListRequest } from "../reads"
import { sessionControls } from "./controls"
import { waitWithinCallBudget } from "../../../call-budget/call-deadline"
import {
  type ThreadCreateInput,
  type ThreadHandoffInput,
  type ThreadReadInput,
  type ThreadSendInput,
  type ThreadToolResult,
} from "../../contracts"
import { resolve } from "../../address/lazy"
import { locate, sendThread, sendToTarget, type DeliveryEnvelopeMarks } from "../../sdk-send"
import { readThread } from "../reads"
import { createScopeRefusal } from "../../control/create-scope"
import { withReadParentage } from "../../tools/parentage"
import { withQueuedTurns } from "../../tools/queued-turns"
import { createThread } from "../../control/create"
import { awaitPromptStart, FIRST_PROMPT_START_RESERVE_MS, FIRST_PROMPT_START_WAIT_MS } from "../../control/prompt-start"
import { type ThreadHostView, type ThreadToolSurfaceOptions } from "../../tools/ports"
import { failure } from "../../tools/internals"
import { createSessionExecution } from "./execution"
import { renderSend } from "./send-result"
import { withTargetEngineOutdated } from "../../tools/engine-outdated"
export type SessionInvocation = {
  readonly id?: string | undefined
  readonly callerId: string
  readonly signal?: AbortSignal | undefined
  readonly envelope?: DeliveryEnvelopeMarks | undefined
}
export type Operator = { readonly kind: "operator"; readonly uid: number | string; readonly user: string }
export function sessionOperations(surface: ThreadToolSurfaceOptions, operator?: Operator) {
  const execution = createSessionExecution(surface, operator)
  const { execute, options, view, pipeline, dispose } = execution
  const { store } = options
  async function deliver(
    current: ThreadHostView,
    value: ThreadSendInput | ThreadHandoffInput,
    idempotencyKey: string,
    callerId: string,
    resolvedBy?: "exact_name" | "fuzzy",
    envelope?: DeliveryEnvelopeMarks,
  ): Promise<ThreadToolResult> {
    const routed = await sendThread(
      options,
      pipeline,
      resolve,
      current,
      value,
      idempotencyKey,
      operator ?? { kind: "session", id: callerId },
      operator !== undefined && resolvedBy === undefined ? operatorSendArgs(value) : value,
      resolvedBy === "fuzzy" ? "fuzzy" : "exact",
      envelope,
    )
    if (routed.kind === "error") return routed
    let answer: ThreadToolResult
    if (operator !== undefined && resolvedBy === undefined && routed.sent.kind === "ok") {
      const { thread_id, ...facts } = routed.sent
      answer = inSendResultOrder({
        ...facts,
        thread: thread_id,
        link: sentThreadLink(thread_id, current, routed.target),
      }) as ThreadToolResult
    } else answer = renderSend(options, current, routed.target, routed.sent, resolvedBy)
    return withTargetEngineOutdated(answer, routed.target, current, options.installedEngineVersion)
  }
  return {
    dispose,
    create: (args: SdkCreateRequest, call: SessionInvocation) => {
      const prepared = prepareCreate(args)
      if ("failure" in prepared) return Promise.resolve(prepared.failure)
      return execute(
        "thread_create",
        call.id,
        prepared.value,
        call.callerId,
        async (current, value, operationId, callerId, retrying) => {
          if (value.resume)
            return options.loadResume === undefined
              ? failure(
                  "unsupported",
                  "This host offers no resume.",
                  "Resume from a session whose host runs the thread client.",
                )
              : (await options.loadResume())(options, current, value, callerId, () =>
                  locate(
                    options,
                    resolve,
                    current,
                    value.thread ?? "",
                    value.all_scope,
                    operator ?? { kind: "session", id: callerId },
                    "exact",
                  ),
                )
          if (value.all_scope === false) return createScopeRefusal()
          return createThread(options, current, value, {
            first: prepared.first,
            operationId,
            callerId,
            retrying,
            view: () => view(),
            deliverPrompt: async (prompted, target, send, key) =>
              renderSend(
                options,
                prompted,
                target,
                await sendToTarget(
                  options,
                  pipeline,
                  prompted,
                  target,
                  send,
                  key,
                  operator ?? { kind: "session", id: callerId },
                  send,
                  { authority: "creator" },
                ),
              ),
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
        call.signal,
        prepared.receiptInput,
      )
    },
    list: (args: CoreListRequest, call: SessionInvocation) => {
      const { workspace, device, project, name, archived, ...toolInput } = args
      return execute(
        "thread_list",
        call.id,
        toolInput,
        call.callerId,
        async (current) => listInView(options, current, args, listAcross),
        call.signal,
        args,
      )
    },
    read: async (args: ThreadReadInput, call: SessionInvocation) => {
      const result = await execute(
        "thread_read",
        call.id,
        args,
        call.callerId,
        async (current, value, _operationId, callerId) =>
          withQueuedTurns(
            options.store,
            await withReadParentage(options.store, await readThread(options, current, value, callerId, call.signal)),
          ),
        call.signal,
      )
      // Include failures before dispatch (listing, admission, deadline) as well as the holder's answer.
      if (result.kind === "error") {
        const reason = result.error.details?.reason ?? result.error.code
        const line = ["thread_read", JSON.stringify(args.thread), reason].join(" ")
        reportUnexpected(() => options.onReadFailure?.(line), undefined)
      }
      return result
    },
    send: (args: ThreadSendInput, call: SessionInvocation) =>
      execute(
        "thread_send",
        call.id,
        args,
        call.callerId,
        async (current, value, operationId, callerId) =>
          deliver(current, value, operationId, callerId, undefined, call.envelope),
        call.signal,
      ),
    handoff: (args: ThreadHandoffInput, call: SessionInvocation) =>
      execute(
        "thread_handoff",
        call.id,
        args,
        call.callerId,
        async (current, value, operationId, callerId) =>
          deliver(
            current,
            value,
            operationId,
            callerId,
            operator === undefined && value.match === "fuzzy" ? "fuzzy" : "exact_name",
          ),
        call.signal,
      ),
    ...sessionControls(execution, operator),
  }
}
