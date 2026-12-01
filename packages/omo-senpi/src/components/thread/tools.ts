import {
  TOOL_CALL_BUDGET_MS,
  callMutation,
  preparesMutation,
  callSignal,
  retainOpenOutcome,
  unlessAborted,
  waitWithinCallBudget,
  withCallDeadline,
} from "../call-budget/call-deadline"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { threadToolFailure } from "./errors"
import { type Static } from "typebox"
import {
  parseThreadParams,
  threadToolParamSchemas,
  type ThreadCloseInput,
  type ThreadCreateInput,
  type ThreadHandoffInput,
  type ThreadInterruptInput,
  type ThreadRetractInput,
  type ThreadListInput,
  type ThreadReadInput,
  type ThreadRenameInput,
  type ThreadSendInput,
  type ThreadSetModelInput,
  type ThreadSetReasoningInput,
  type ThreadArchiveInput,
  type DevicesInput,
  type HarnessesInput,
  type ModelsInput,
  type ThreadToolName,
  type ThreadToolAnswer,
  type ThreadToolResult,
} from "./contracts"
import { THREAD_FAMILY_PROMPT_GUIDELINES } from "./metadata"
import { withClosedRows } from "./remote/closed-rows"
import { threadLink } from "./thread-link"
import { isReadCursor } from "../../../../omo-native/bin/lib/thread-read-cursor.js"
import { invalidReadCursor } from "./reader"
import { sentThreadLink } from "./tools/send-link"
export type { ThreadTranscriptEntry } from "./reader"
import { resolve } from "./address/lazy"
import { locate, sendThread, sendToTarget, viewForSend, type DeliveryEnvelopeMarks } from "./sdk-send"
import { accountDevices } from "./address/account"
import type { DeliveryOutcome, DeliveryTarget } from "./gateway/transport"
import { createGatewayServices } from "./tools/gateway-services"
import { listThreads, readThread, withBacklog } from "./tools/read-ops"
import { withQueuedTurns } from "./tools/queued-turns"
import { withParentage, withReadParentage } from "./tools/parentage"
import { withStructuredTurn } from "./tools/structured-turn"
import { archiveThread } from "./tools/archive-ops"
import { omoHarnesses } from "./tools/harnesses"
import { listModels } from "./tools/models-op"
import { rowState, threadModel } from "./tools/thread-state"
import { threadToolPermission } from "./tools/local-permission"
import { withThreadRenderers } from "./tools/render"
import { threadSendPermission } from "./tools/reply-permission"
import { closeLocated, holderPort, listAcross, omoDevices, readReceipt } from "./remote/lazy-ops"
import { type RemoteThreadSurface, rowCreatedAt, rowFolder } from "./remote/ports"
import { locateControl } from "./control/locate"
import { notLiveAnswer } from "./control/not-live"
import { createThread } from "./control/create"
import { awaitPromptStart, FIRST_PROMPT_START_RESERVE_MS, FIRST_PROMPT_START_WAIT_MS } from "./control/prompt-start"
import { interruptThread, NOT_LIVE, setModelOn, setThinkingLevelOn } from "./control/operations"
import { retractThread } from "./control/retract"
import { renameThread } from "./control/rename"
import { isHostTimeout } from "./tools/session-error"
import { loadRefusalTexts, refusalTextsLoaded } from "./refusal-texts"
import { thrown, type ThrownWording } from "./sdk-core/failures"
import { controlIdentity, controlRefusalOf } from "./control/port"
import { CANCELLED_BEFORE_START, createReceipts, type Retrying } from "./control/receipt-book"
import { registerExtensionTools, resolveCallerDurableId, type ExtensionToolHost } from "./tools/extension-tools"
import { originateSubsessionNotice, type SubsessionNoticeDeps } from "./subsession-notice"
import { createMonitorTargetResolver, installMonitorTargetResolution } from "./tools/monitor-target"
export type { ThreadHost, ThreadHostSession, ThreadToolSurfaceOptions } from "./tools/ports"
export { UNKNOWN_CALLER } from "./tools/ports"
import {
  UNKNOWN_CALLER,
  type ThreadHostView,
  type ThreadHostViewRequest,
  type ThreadToolSurfaceOptions,
} from "./tools/ports"
import {
  degradedSummary,
  failure,
  hostView,
  metadata,
  output,
  sendAddressBook,
  summary,
  targetSession,
  type AnyTool,
  type ToolOutput,
} from "./tools/internals"
import { threadRow } from "./tools/thread-row"

export { RECEIPT_RECOVERY_MAX_KEYS } from "./control/receipt-recovery"
/** #13426: read through a call, so a check after an await is not narrowed away by an earlier one. */
const isCancelled = (signal: AbortSignal | undefined): boolean => signal?.aborted === true

/** The tools that only read: their receipt is admitted up front and they own their result once started. */
const readsOnly = (name: ThreadToolName): boolean =>
  name === "thread_read" || name === "thread_list" || name === "harnesses" || name === "devices"

/** #13426: thrown inside a call that was cancelled before its side effect started. */
const NOT_STARTED = Symbol("thread-tool-not-started")

/** #13426: the caller cancelled the call while it ran; what it already sent may have reached the thread. */
const CANCELLED_WHILE_RUNNING = failure(
  "cancelled",
  "The call was cancelled while it ran; what it already sent may have reached the thread.",
  "Read the thread (tool.thread_read() in an eval cell) before calling it again.",
)

/**
 * #13426: a command to another device stops holding its call once the call is cancelled. The command may already have
 * reached the device, so the call reads it as `uncertain` (never as undone); a late answer is dropped.
 */
const RELEASED_ON_ABORT = new WeakMap<RemoteThreadSurface["sessions"], RemoteThreadSurface["sessions"]>()

function releasedOnAbort(remote: RemoteThreadSurface): RemoteThreadSurface {
  // One wrapper per port: what is kept per port (the transcript tail's pages) stays shared by every surface over it.
  let sessions = RELEASED_ON_ABORT.get(remote.sessions)
  if (sessions === undefined) {
    const port = remote.sessions
    const sessionCommand: RemoteThreadSurface["sessions"]["sessionCommand"] = async (
      device,
      sessionId,
      rpc,
      options,
    ) => {
      const sent = String(rpc.type).startsWith("get_")
        ? port.sessionCommand(device, sessionId, rpc, options)
        : callMutation(port.sessionCommand, device, sessionId, rpc, options)
      const signal = callSignal()
      if (signal === undefined) return await sent
      const settled = await unlessAborted(sent, signal)
      return settled === undefined ? { kind: "uncertain", reason: "cancelled" } : settled.value
    }
    sessions = {
      ...port,
      sessionCommand: preparesMutation(sessionCommand),
      endpointCommand: async (device, rpc, options) => {
        if (rpc.type !== "open_session") return await port.endpointCommand(device, rpc, options)
        // execute races the caller, not the owned connection. Its finally closes only on the actual reply.
        const opened = await callMutation(port.endpointCommand, device, rpc, options)
        if (opened.kind === "ok") retainOpenOutcome()
        return opened
      },
    }
    RELEASED_ON_ABORT.set(port, sessions)
  }
  return { ...remote, sessions }
}

/** How the agent's thread tools word the refusals a thrown failure maps to (B8's one mapping, sdk-core/failures.ts). */
const TOOL_WORDING: ThrownWording = {
  hostUnavailable: "Retry when the shared Senpi host is running.",
  unsupported: (command) =>
    `The target's endpoint does not accept ${command}: that terminal runs an engine from before terminal session controls.`,
  unsupportedNext:
    "Update omo where that terminal runs and restart it, or use thread_send and thread_read (tool.thread_send() and tool.thread_read() in an eval cell); thread_list (tool.thread_list() in an eval cell) shows each thread's controls.",
  unexpectedNext: "Call thread_list (tool.thread_list() in an eval cell) and retry after checking the target.",
}

export function createThreadTools(options: ThreadToolSurfaceOptions): readonly AnyTool[] {
  return buildThreadTools(options).tools
}

/** thread_send as `callerId` with no tool call behind it, through the same wrapper a tool call takes (#14430 operator alerts). */
export type ThreadSendAs = (callerId: string, args: ThreadSendInput) => Promise<ThreadToolResult>

function buildThreadTools(surface: ThreadToolSurfaceOptions): {
  readonly tools: readonly AnyTool[]
  readonly sendAs: ThreadSendAs
  readonly notices: SubsessionNoticeDeps
  readonly dispose: () => void
} {
  // One ledger of the threads these tools closed on other devices, read by every tool through the remote surface (#14170).
  const options =
    surface.remote === undefined ? surface : { ...surface, remote: releasedOnAbort(withClosedRows(surface.remote)) }
  const { store, pipeline } = createGatewayServices(options, () => view({ offline: true }))
  const now = options.now ?? store.now
  async function view(request?: ThreadHostViewRequest): Promise<ThreadHostView> {
    // An offline view reads nothing live, so it needs no host (omo#15650: only a live view ensures one).
    if (request?.offline !== true) await options.ensureHost?.()
    return hostView(options, request)
  }
  // Every receipted call is admitted, replayed and settled by the thread core's one receipt protocol (#14995).
  const receipts = createReceipts(store, now, options.onUnexpected)
  async function execute<T extends ThreadToolName>(
    name: T,
    callId: string,
    args: unknown,
    ectx: unknown,
    sideEffect: (
      view: ThreadHostView,
      value: Static<(typeof threadToolParamSchemas)[T]>,
      operationId: string,
      callerId: string,
      retrying: { readonly error_note: string | null } | undefined,
    ) => Promise<ThreadToolAnswer>,
    signal?: AbortSignal,
  ): Promise<ToolOutput> {
    // #13426: a call its caller already cancelled runs nothing, not even its receipt.
    if (signal?.aborted === true) return output(CANCELLED_BEFORE_START)
    // #15812: the refusal templates load from the thread client sidecar before anything that may render one.
    if (!refusalTextsLoaded())
      try {
        await loadRefusalTexts()
      } catch (error) {
        return output(thrown(error, options.onUnexpected, TOOL_WORDING))
      }
    const parsed = parseThreadParams(threadToolParamSchemas[name], args, { tool: name })
    if (parsed.kind === "error") return output(parsed as ThreadToolResult)
    const value = parsed.value as Static<(typeof threadToolParamSchemas)[T]>
    if (name === "thread_read" && "cursor" in value && typeof value.cursor === "string" && !isReadCursor(value.cursor))
      return output(invalidReadCursor())
    const callerId =
      (ectx as { sessionManager?: { getSessionId?: () => string } } | undefined)?.sessionManager?.getSessionId?.() ??
      options.callerSessionId()
    if (
      name === "thread_read" &&
      "delivery_id" in value &&
      typeof value.delivery_id === "string" &&
      "thread" in value &&
      typeof value.thread === "string"
    ) {
      // This branch precedes view()/ensureHost and the read tool's own receipt admission.
      return output(await readReceipt(store, options.remote, callerId, value.thread, value.delivery_id, now()))
    }
    const explicitKey =
      "idempotency_key" in value ? (value as { idempotency_key?: string }).idempotency_key?.trim() : undefined
    const scope = {
      principal: `session:${callerId}`,
      operation: name,
      idempotency_key: explicitKey !== undefined && explicitKey.length > 0 ? explicitKey : `call:${callId}`,
    }
    // A send owns its idempotency: the gateway engine's receipt is written in the delivery's own
    // transaction and answers a lost ACK with `idempotency_uncertain` + the row state.
    const receipted = !(name === "thread_send" || name === "thread_handoff")
    // An earlier run under this key failed after it may have acted: only thread_create may run again, and it decides (#14060).
    let retrying: Retrying
    let admitted = false
    let dispatched = false
    let pending: Promise<ToolOutput | undefined> | undefined
    // The lookup only reads; the admission itself reserves an uncertain create for this retry (#14623 H1).
    const begin = async (inspect: boolean): Promise<ToolOutput | undefined> => {
      const admission = await receipts.admit(scope, value, { inspect, cancelled: () => isCancelled(signal) })
      if (admission.kind === "answer") return output(admission.result)
      if (admission.retrying !== undefined) retrying = admission.retrying
      if (!inspect) admitted = true
      return undefined
    }
    const admit = () => (pending ??= begin(false))
    const ready = async () => {
      if (dispatched) return
      if (isCancelled(signal)) throw NOT_STARTED
      if (receipted && !admitted && (await admit()) !== undefined) throw NOT_STARTED
    }
    const failed = async (error: unknown): Promise<ToolOutput> => {
      if (admitted) await receipts.fail(scope, error)
      // #15636: a host that did not answer is a host refusal, never an internal error. A create's receipt already keeps
      // what the open may have done (settled above), so a same-key retry finds that thread instead of opening another.
      if (isHostTimeout(error)) {
        return output(
          failure(
            "host_unavailable",
            "The thread host on this device took the connection but did not answer within the call's time.",
            scope.idempotency_key.startsWith("call:")
              ? "Retry when the shared Senpi host answers again; check it with thread_list (tool.thread_list() in an eval cell) first."
              : `Retry with the same idempotency_key (${scope.idempotency_key}) when the shared Senpi host answers again.`,
            { reason: "request_timeout" },
          ),
        )
      }
      // The one thrown-failure mapping (B8): a typed refusal keeps its fields; an unexpected exception answers fixed text
      // and its value goes to this engine's local log only.
      return output(thrown(error, options.onUnexpected, TOOL_WORDING))
    }
    // #13426: cancelled before anything mutating left this device. Nothing ran, so the receipt is dropped and the same
    // key runs again; a release the store cannot record leaves the key recoverable instead of uncertain.
    const notStarted = async (): Promise<ToolOutput> => {
      if (pending !== undefined) await pending
      if (admitted) await receipts.abandon(scope, retrying)
      return output(CANCELLED_BEFORE_START)
    }
    // #13426: the caller may cancel while the receipt is admitted (an await after the first check); nothing has run yet.
    if (isCancelled(signal)) return await notStarted()
    let result: ThreadToolAnswer
    try {
      // Replay or recover an existing key before doing any work. For a fresh mutation the
      // authoritative, transactional admission waits until its port has finished preparing.
      if (receipted) {
        if (readsOnly(name)) {
          const prior = await admit()
          if (isCancelled(signal)) return await notStarted()
          if (prior !== undefined) return prior
        } else {
          const lookup = begin(true)
          const prior = signal === undefined ? { value: await lookup } : await unlessAborted(lookup, signal)
          if (prior === undefined || isCancelled(signal)) return await notStarted()
          if (prior.value !== undefined) return prior.value
        }
      }
      // A send takes nothing live as the offline case: its view never raises host_unavailable.
      // A reply whose sender is on another device resolves there alone (A4.3.1), so it takes no local listing.
      const sendTo = name === "thread_send" && "thread" in value && typeof value.thread === "string" ? value.thread : ""
      // omo#14130: the call's one budget (call-deadline.ts) starts before its view, so the view's reads count against it.
      const work = withCallDeadline(
        Date.now() + TOOL_CALL_BUDGET_MS,
        async () => {
          const current =
            sendTo !== ""
              ? await viewForSend(options, sendTo, () => view({ offline: true }))
              : await view(receipted ? undefined : { offline: true })
          // Reads own their result once started; mutators claim dispatch at the first write instead.
          if (signal?.aborted === true) throw NOT_STARTED
          if (readsOnly(name)) dispatched = true
          return await sideEffect(current, value, scope.idempotency_key, callerId, retrying)
        },
        signal,
        () => {
          if (!dispatched && isCancelled(signal)) throw NOT_STARTED
          dispatched = true
        },
        ready,
      )
      if (signal === undefined) result = await work
      else {
        const settled = await unlessAborted(work, signal)
        if (settled === undefined) {
          if (!dispatched) return await notStarted()
          if (receipted) receipts.settleLate(scope, work, retrying)
          return output(CANCELLED_WHILE_RUNNING)
        }
        result = settled.value
      }
    } catch (error) {
      if (!dispatched && isCancelled(signal)) return await notStarted()
      // A transport may translate an admission refusal into its own failure. The receipt wins.
      const prior = pending === undefined ? undefined : await pending
      if (prior !== undefined) return prior
      if (error === NOT_STARTED) return await notStarted()
      // A control's typed refusal is the call's answer, recorded like one: a retry under the same key replays it.
      const refusal = controlRefusalOf(error)
      if (refusal === undefined) return await failed(error)
      result = { kind: "error", error: refusal }
    }
    if (receipted && !admitted) {
      if (isCancelled(signal)) return await notStarted()
      const prior = await admit()
      if (prior !== undefined) return prior
      if (isCancelled(signal)) return await notStarted()
    }
    if (receipted) await receipts.settle(scope, result, retrying)
    return output(result)
  }

  /**
   * One body for a new, an existing or a forked thread, here or on another device (#12884): the shape checks, then
   * placement (the only step that reads the device), then the name checked against the threads the target device
   * sees, then one open through the SessionHost - a created or forked session starting in its creator's approval mode
   * on either device - then the creator record and the alias. An existing thread that is live already is answered
   * from placement (`deduplicated`), so no second open reaches it anywhere.
   */
  const create: AnyTool = {
    ...metadata("thread_create"),
    // A resume can start a turn in another session: its own permission, never a reply allowance or a thread_send rule.
    permissionParser: (input) =>
      threadToolPermission(input.resume === true ? "thread_resume" : "thread_create", options)(input),
    parameters: threadToolParamSchemas.thread_create,
    promptGuidelines: [THREAD_FAMILY_PROMPT_GUIDELINES],
    execute: (id: string, args: ThreadCreateInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_create",
        id,
        args,
        ectx,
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
                    { kind: "session", id: callerId },
                    "exact",
                  ),
                )
          if (value.all_scope !== undefined)
            return failure(
              "invalid_arguments",
              "all_scope applies only to resume.",
              "Remove all_scope or request resume.",
            )
          return createThread(options, current, value, {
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
                  { kind: "session", id: callerId },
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
        signal,
      ),
  }
  const list: AnyTool = {
    ...metadata("thread_list"),
    parameters: threadToolParamSchemas.thread_list,
    execute: (id: string, args: ThreadListInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_list",
        id,
        args,
        ectx,
        async (current, value) =>
          await withParentage(
            options.store,
            await listAcross(
              options.remote,
              await withBacklog(options.store, listThreads(options, current, value.all_scope, value.state)),
              value.all_scope === true,
              value.state,
            ),
            value.children_of,
          ),
        signal,
      ),
  }
  const read: AnyTool = {
    ...metadata("thread_read"),
    parameters: threadToolParamSchemas.thread_read,
    execute: (id: string, args: ThreadReadInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_read",
        id,
        args,
        ectx,
        async (current, value, _operationId, callerId) =>
          withQueuedTurns(
            options.store,
            await withReadParentage(
              options.store,
              withStructuredTurn(
                options,
                current,
                await readThread(options, current, value, callerId, signal),
                value.cursor,
              ),
            ),
          ),
        signal,
      ),
  }
  const send: AnyTool = {
    ...metadata("thread_send"),
    permissionParser: threadSendPermission(options),
    parameters: threadToolParamSchemas.thread_send,
    execute: (id: string, args: ThreadSendInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_send",
        id,
        args,
        ectx,
        async (current, value, operationId, callerId) => deliver(current, value, operationId, callerId),
        signal,
      ),
  }
  const sendAs: ThreadSendAs = async (callerId, args) => {
    const sent = await execute(
      "thread_send",
      `send-as:${args.idempotency_key ?? callerId}`,
      args,
      { sessionManager: { getSessionId: () => callerId } },
      async (current, value, operationId, id) => deliver(current, value, operationId, id),
    )
    // thread_send answers through deliver(), which answers a ThreadToolResult only.
    return sent.details.result as ThreadToolResult
  }
  // #15221 row 25: each sub-session notice is a thread_send as the session whose engine walks, queued behind its target's
  // turn (never a steer), under its own key; a refused one stops the walk, and the caller logs it.
  const notices: SubsessionNoticeDeps = {
    store: options.store,
    thisDevice: async () =>
      options.remote === undefined ? "" : ((await accountDevices(options.remote.client)).here ?? ""),
    send: async (notice) => {
      const args: ThreadSendInput = {
        thread: notice.address,
        message: notice.text,
        delivery: "follow_up",
        idempotency_key: notice.idempotency_key,
      }
      const sent = await execute(
        "thread_send",
        `notice:${notice.idempotency_key}`,
        args,
        { sessionManager: { getSessionId: () => notice.from } },
        async (current, value, operationId, id) =>
          deliver(current, value, operationId, id, undefined, { notice: notice.notice }),
      )
      const result = sent.details.result
      if (result.kind === "error") throw new Error(`${result.error.code}: ${result.error.message}`)
    },
  }
  const interrupt: AnyTool = {
    ...metadata("thread_interrupt"),
    parameters: threadToolParamSchemas.thread_interrupt,
    execute: (id: string, args: ThreadInterruptInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_interrupt",
        id,
        args,
        ectx,
        async (current, value, _operationId, callerId) => {
          const located = await locateControl(options, current, value.thread, value.all_scope, callerId)
          if (located.kind === "error") return located.result
          if (located.kind === "not_live") return NOT_LIVE
          return await interruptThread(located.control, value.turn_id)
        },
        signal,
      ),
  }
  const retract: AnyTool = {
    ...metadata("thread_retract"),
    parameters: threadToolParamSchemas.thread_retract,
    execute: (id: string, args: ThreadRetractInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_retract",
        id,
        args,
        ectx,
        async (current, value, _operationId, callerId) =>
          retractThread(
            options,
            current,
            value,
            callerId,
            callerId === UNKNOWN_CALLER ? undefined : `session:${callerId}`,
          ),
        signal,
      ),
  }
  const close: AnyTool = {
    ...metadata("thread_close"),
    parameters: threadToolParamSchemas.thread_close,
    execute: (id: string, args: ThreadCloseInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_close",
        id,
        args,
        ectx,
        async (current, value, _operationId, callerId) => {
          const located = await locateControl(options, current, value.thread ?? "self", value.all_scope, callerId)
          if (located.kind === "error") return located.result
          if (value.mine === true) {
            const target = located.kind === "control" ? located.control.thread_id : located.thread_id
            const refused = await notOpenedBy(options, current, callerId, target)
            if (refused !== undefined) return refused
          }
          // A close retires the thread (dev's #15211) here, on the device that holds it (omo#15268) and in this device's
          // engine; what this device's gateway holds for one nothing live holds is answered first (#14648).
          const remote = options.remote
          return await closeLocated(
            located,
            value,
            {
              sessions: options.sessionsDirectory?.(),
              now: () => options.store.now(),
              ...(remote === undefined ? {} : { holder: holderPort(remote) }),
              ...(options.host.retireSession === undefined ? {} : { engine: options.host.retireSession }),
            },
            store,
          )
        },
        signal,
      ),
  }
  const handoff: AnyTool = {
    ...metadata("thread_handoff"),
    parameters: threadToolParamSchemas.thread_handoff,
    execute: (id: string, args: ThreadHandoffInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_handoff",
        id,
        args,
        ectx,
        async (current, value, operationId, callerId) =>
          deliver(current, value, operationId, callerId, value.match === "fuzzy" ? "fuzzy" : "exact_name"),
        signal,
      ),
  }
  const rename: AnyTool = {
    ...metadata("thread_rename"),
    parameters: threadToolParamSchemas.thread_rename,
    execute: (id: string, args: ThreadRenameInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_rename",
        id,
        args,
        ectx,
        async (current, value, operationId, callerId) => renameThread(options, current, value, operationId, callerId),
        signal,
      ),
  }
  const setModel: AnyTool = {
    ...metadata("thread_set_model"),
    parameters: threadToolParamSchemas.thread_set_model,
    execute: (id: string, args: ThreadSetModelInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_set_model",
        id,
        args,
        ectx,
        async (current, value, operationId, callerId) => {
          const located = await locateControl(options, current, value.thread, value.all_scope, callerId)
          if (located.kind === "error") return located.result
          if (located.kind === "not_live") return NOT_LIVE
          return await setModelOn(located.control, value.model, value.provider, {
            effectKey: { principal: `session:${callerId}`, key: operationId },
          })
        },
        signal,
      ),
  }
  const setReasoning: AnyTool = {
    ...metadata("thread_set_reasoning"),
    parameters: threadToolParamSchemas.thread_set_reasoning,
    execute: (id: string, args: ThreadSetReasoningInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_set_reasoning",
        id,
        args,
        ectx,
        async (current, value, _operationId, callerId) => {
          const located = await locateControl(options, current, value.thread, value.all_scope, callerId)
          if (located.kind === "error") return located.result
          if (located.kind === "not_live") return NOT_LIVE
          return await setThinkingLevelOn(located.control, value.level, value.scope)
        },
        signal,
      ),
  }
  const archive: AnyTool = {
    ...metadata("thread_archive"),
    parameters: threadToolParamSchemas.thread_archive,
    execute: (id: string, args: ThreadArchiveInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_archive",
        id,
        args,
        ectx,
        async (current, value, _operationId, callerId) => archiveThread(options, current, value, callerId),
        signal,
      ),
  }
  // FAP `models` reads only the session's model registry: no thread, host view or receipt is involved.
  const models: AnyTool = {
    ...metadata("models"),
    parameters: threadToolParamSchemas.models,
    execute: async (_id: string, args: ModelsInput, signal, _onUpdate, ectx) => {
      if (isCancelled(signal)) return output(CANCELLED_BEFORE_START)
      const parsed = parseThreadParams(threadToolParamSchemas.models, args, { tool: "models" })
      if (parsed.kind === "error") return output(parsed)
      try {
        return output(await listModels(parsed.value, ectx))
      } catch {
        return output(
          failure(
            "internal_error",
            "Reading the model list failed.",
            "Retry without refresh, or pass a provider/id the device runs.",
          ),
        )
      }
    },
  }
  const harnesses: AnyTool = {
    ...metadata("harnesses"),
    parameters: threadToolParamSchemas.harnesses,
    execute: (id: string, args: HarnessesInput, signal, _onUpdate, ectx) =>
      execute("harnesses", id, args, ectx, async () => await omoHarnesses(options.host), signal),
  }
  const devices: AnyTool = {
    ...metadata("devices"),
    parameters: threadToolParamSchemas.devices,
    execute: (id: string, args: DevicesInput, signal, _onUpdate, ectx) =>
      execute("devices", id, args, ectx, async () => await omoDevices(options.remote), signal),
  }
  const dispose = () => {
    pipeline.dispose()
    receipts.dispose()
  }
  return {
    tools: [
      create,
      list,
      read,
      send,
      interrupt,
      retract,
      close,
      handoff,
      rename,
      setModel,
      setReasoning,
      archive,
      harnesses,
      devices,
      models,
    ].map((tool) =>
      withThreadRenderers({
        ...tool,
        permissionParser: tool.permissionParser ?? threadToolPermission(tool.name, options),
      }),
    ),
    sendAs,
    notices,
    dispose,
  }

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
      { kind: "session", id: callerId },
      value,
      resolvedBy === "fuzzy" ? "fuzzy" : "exact",
      envelope,
    )
    return routed.kind === "error" ? routed : renderSend(options, current, routed.target, routed.sent, resolvedBy)
  }
}

/** Render delivery facts in the tool contract, including links and handoff target details. */
function renderSend(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  target: DeliveryTarget,
  sent: DeliveryOutcome,
  resolvedBy?: "exact_name" | "fuzzy",
): ThreadToolResult {
  if (sent.kind === "error") return { kind: "error", error: sent.error }
  if ("device" in sent) {
    // The relay leg answers with the same delivery facts as the local one (#13014, #13036); it knows no endpoint on that device.
    const facts = {
      ...(sent.outcome === undefined ? {} : { outcome: sent.outcome }),
      ...(sent.delivery_id === undefined ? {} : { delivery_id: sent.delivery_id }),
      ...(sent.effective_mode === undefined ? {} : { effective_mode: sent.effective_mode }),
      device: sent.device,
    }
    const row = target.kind === "remote" ? target.row : undefined
    // #13304: another device's title and project are printed escaped.
    if (resolvedBy === undefined || row === undefined)
      return {
        kind: "ok",
        thread: sent.thread_id,
        link: sentThreadLink(sent.thread_id, undefined, target),
        delivery: sent.delivery,
        deduplicated: sent.deduplicated,
        ...facts,
      }
    const seen = new Date(row.updated_ms).toISOString()
    return {
      kind: "ok",
      ...threadRow({
        thread_id: sent.thread_id,
        name: escapeForDisplay(row.title),
        status: "live",
        state: rowState(row),
        ...threadModel(row.model),
        cwd: escapeForDisplay(rowFolder(row)),
        created_at: rowCreatedAt(row),
        updated_at: seen,
        device: row.device,
        link: threadLink(sent.thread_id, escapeForDisplay(row.title)),
      }),
      resolved_by: resolvedBy,
      delivery: sent.delivery,
      deduplicated: sent.deduplicated,
      ...facts,
    } as ThreadToolResult
  }
  const threadId = sent.thread_id
  const facts = {
    ...(sent.outcome === undefined ? {} : { outcome: sent.outcome }),
    delivery_id: sent.delivery_id,
    effective_mode: sent.effective_mode,
    ...(sent.collapsed === true ? { collapsed: true as const } : {}),
  }
  if (resolvedBy === undefined) {
    return {
      kind: "ok",
      thread: threadId,
      link: sentThreadLink(threadId, current, target),
      delivery: sent.delivery,
      message_seq: sent.message_seq,
      deduplicated: sent.deduplicated,
      ...facts,
    }
  }
  const session = targetSession(current, threadId)
  const entry = sendAddressBook(options, current, threadId, true).find((candidate) => candidate.thread_id === threadId)
  const thread =
    session !== undefined ? summary(session, entry) : entry !== undefined ? degradedSummary(entry) : undefined
  if (thread === undefined)
    return failure(
      "not_found",
      `Thread ${threadId} is not in the address book.`,
      "Call thread_list (tool.thread_list() in an eval cell) and retry.",
    )
  return {
    kind: "ok",
    ...threadRow(thread),
    resolved_by: resolvedBy,
    delivery: sent.delivery,
    message_seq: sent.message_seq,
    deduplicated: sent.deduplicated,
    ...facts,
  }
}

/**
 * Registers the twelve tools, and with `pi.on` the store extensions' session tools at each `session_start`
 * (`tools/extension-tools.ts`); `dispose` (shutdown) drops the receipt-recovery keys.
 */
export function registerThreadTools(
  pi: ExtensionToolHost,
  options: ThreadToolSurfaceOptions,
  log: (line: string) => void = () => undefined,
): { readonly sendAs: ThreadSendAs; readonly notices: SubsessionNoticeDeps; readonly dispose: () => void } {
  const built = buildThreadTools(options)
  // Thread tools run on the loop side of a split session (engine `ToolDefinition.runs`).
  for (const tool of built.tools) pi.registerTool({ ...tool, runs: "brain" })
  if (pi.on !== undefined) {
    const host = pi as ExtensionToolHost & Required<Pick<ExtensionToolHost, "on">>
    registerExtensionTools(host, options, log, (outside) => originateSubsessionNotice(built.notices, outside))
    installMonitorTargetResolution(host, createMonitorTargetResolver(options), options.callerSessionId)
  }
  return { sendAs: built.sendAs, notices: built.notices, dispose: built.dispose }
}

/** `thread_close` with `mine` (#15221 row 25): a thread the calling session did not open is refused, and nothing is closed. */
async function notOpenedBy(
  options: ThreadToolSurfaceOptions,
  view: ThreadHostView,
  callerId: string,
  thread: string,
): Promise<ThreadToolResult | undefined> {
  const caller = resolveCallerDurableId(options, view, callerId)
  const opener = await options.store.threadOpener(thread)
  if (caller !== undefined && opener?.creator_durable_id === caller) return undefined
  return {
    kind: "error",
    error: threadToolFailure(
      "not_creator",
      `This session did not open thread ${thread}, so a close limited to its own threads leaves it open.`,
      "Close it without mine, or ask the session that opened it (its created_by in tool.thread_list() in an eval cell).",
      { thread, ...(opener === undefined ? {} : { opened_by: opener.creator_durable_id }) },
    ),
  }
}
