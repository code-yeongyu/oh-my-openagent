import {
  TOOL_CALL_BUDGET_MS,
  callMutation,
  preparesMutation,
  callSignal,
  retainOpenOutcome,
  unlessAborted,
  waitWithinCallBudget,
  withCallDeadline,
  withinCallBudget,
} from "../call-budget/call-deadline"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { gatewaySchemaRefusal, threadToolFailure } from "./errors"
import type { ThreadToolFailure } from "./errors"
import { type Static } from "typebox"
import { toThreadAddressEntries } from "./address-book"
import { type ThreadAddressEntry } from "./addressing"
import { resolveAddress } from "./address/lazy"
import {
  parseThreadParams,
  threadToolParamSchemas,
  type ThreadCloseInput,
  type ThreadCreateInput,
  type ThreadHandoffInput,
  type ThreadInterruptInput,
  type ThreadListInput,
  type ThreadReadInput,
  type ThreadRenameInput,
  type ThreadSendInput,
  type ThreadSetModelInput,
  type ThreadSetReasoningInput,
  type ThreadArchiveInput,
  type ThreadToolName,
  type ThreadToolResult,
  DEFAULT_THREAD_DELIVERY,
} from "./contracts"
import { THREAD_FAMILY_PROMPT_GUIDELINES } from "./metadata"
import { withClosedRows } from "./remote/closed-rows"
import { threadLink } from "./thread-link"
import { isReadCursor } from "../../../../omo-native/bin/lib/thread-read-cursor.js"
import { invalidReadCursor } from "./reader"
import { retirementOf } from "./retired"
import { retiredFailure } from "./retired-failure"
import { retirementHere } from "./retirement-here"
import { sentThreadLink } from "./tools/send-link"
export type { ThreadTranscriptEntry } from "./reader"
import { hashArgs } from "./gateway/hash-args"
import { GATEWAY_RECEIPT_RETENTION_MS } from "./gateway/constants"
import { isLockWaitExceeded } from "./gateway/lock-wait"
import type { DeliveryPipeline } from "./gateway/pipeline"
import type { DeliveryTarget } from "./gateway/transport"
import type { DeliveryAuthority } from "./gateway/types"
import { createGatewayServices } from "./tools/gateway-services"
import { listThreads, readThread, withBacklog } from "./tools/read-ops"
import { withParentage, withReadParentage } from "./tools/parentage"
import { archiveThread } from "./tools/archive-ops"
import { rowState, threadModel } from "./tools/thread-state"
import { threadToolPermission } from "./tools/local-permission"
import { withThreadRenderers } from "./tools/render"
import { consumedSendersOf, threadSendPermission } from "./tools/reply-permission"
import { otherDevice, replyTargetFailure, replyTargetMismatch } from "./tools/reply-target"
import { accountDevices } from "./address/account"
import { closeLocated, listAcross, readReceipt } from "./remote/lazy-ops"
import { type RemoteThreadSurface, rowCreatedAt, rowFolder } from "./remote/ports"
import { locateControl } from "./control/locate"
import { createThread } from "./control/create"
import { awaitPromptStart, FIRST_PROMPT_START_RESERVE_MS, FIRST_PROMPT_START_WAIT_MS } from "./control/prompt-start"
import { interruptThread, NOT_LIVE, setModelOn, setThinkingLevelOn } from "./control/operations"
import { renameThread } from "./control/rename"
import { sessionErrorText } from "./tools/session-error"
import { controlIdentity, controlRefusalOf } from "./control/port"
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
  addressBook,
  output,
  sendAddressBook,
  sendBookFor,
  summary,
  targetSession,
  type AnyTool,
  type ToolOutput,
  uncertainFailure,
  uncertainNote,
} from "./tools/internals"
import { currentResult, threadRow } from "./tools/thread-row"

/** How many keys a tool surface keeps for recovering receipts whose admission reply was lost. */
export const RECEIPT_RECOVERY_MAX_KEYS = 4_096
/** A registered exact id needs no pre-engine view; the engine validates its one endpoint. */
const PUBLISHED_SEND_VIEW: ThreadHostView = { sessions: [], hosts: [], disk: [] }
/** A reply to a sender on another device resolves on that device alone and reads no view of this one. */
const NO_LOCAL_VIEW: ThreadHostView = { sessions: [], hosts: [], disk: [] }

/**
 * This device's id as one send already read it, keyed by the view that send took (#13483 review L1): the choice of view
 * and the route in `locate` rest on the same read, so a read that fails and then succeeds cannot pick an empty view and
 * then route a local reply into it.
 */
const DEVICE_READ = new WeakMap<ThreadHostView, string | undefined | ThreadToolFailure>()

/** #13426: read through a call, so a check after an await is not narrowed away by an earlier one. */
const isCancelled = (signal: AbortSignal | undefined): boolean => signal?.aborted === true

/** #13426: thrown inside a call that was cancelled before its side effect started. */
const NOT_STARTED = Symbol("thread-tool-not-started")

/** #13426: the caller cancelled the call before it started; nothing ran. */
const CANCELLED_BEFORE_START = failure(
  "cancelled",
  "The call was cancelled before it started; nothing ran.",
  "Call it again if it is still wanted.",
)
/** #13426: the note a reserved create recovery keeps when it is cancelled before it started and had no first cause. */
const CANCELLED_NOTE = "the recovery was cancelled before it started"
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

export function createThreadTools(options: ThreadToolSurfaceOptions): readonly AnyTool[] {
  return buildThreadTools(options).tools
}

/** thread_send as `callerId` with no tool call behind it, through the same wrapper a tool call takes (#14430 operator alerts). */
export type ThreadSendAs = (callerId: string, args: ThreadSendInput) => Promise<ThreadToolResult>

/** What a delivery's envelope carries beyond the send itself: thread_create's creator authority, a sub-session notice. */
type DeliveryEnvelopeMarks = { readonly authority?: DeliveryAuthority; readonly notice?: string }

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
    await options.ensureHost?.()
    return hostView(options, request)
  }
  // Receipts this process began but could not settle (the store gave up at its lock-wait bound):
  // the row stays `prepared` under this instance, which would answer `idempotency_in_progress`
  // forever. A retry of such a key is `idempotency_uncertain` with the note instead.
  const unsettled = new Map<string, string>()
  // Keys whose receipt admission failed without a reply: the store may still have committed the
  // prepared row (its worker exited after the commit), which this instance's retry would read as
  // `in_progress` forever. Nothing ran for such a call, so a retry that finds that row while no
  // invocation of this facade is running the key takes it up and runs the call. Each key is kept
  // until the receipt it may have left expires (admission time + the receipt retention), at most
  // `RECEIPT_RECOVERY_MAX_KEYS` at once: when full, a call under a new key is refused before its
  // admission, so no key that may still need recovering is ever dropped. Disposal clears them.
  const unanswered = new Map<string, number>()
  // Keys whose admission is awaiting the store, with how many calls await it: each may become a
  // recovery key, so it holds a slot from before its admission until the store answers (or the
  // failure leaves it in `unanswered`). Overlapping calls under one key share one slot.
  const admitting = new Map<string, number>()
  const heldSlots = (): number => {
    let held = unanswered.size
    for (const key of admitting.keys()) if (!unanswered.has(key)) held++
    return held
  }
  const recoverable = (key: string, at: number): boolean => {
    const until = unanswered.get(key)
    if (until !== undefined && until <= at) unanswered.delete(key)
    return unanswered.has(key)
  }
  const recoveryFull = (at: number): boolean => {
    if (heldSlots() < RECEIPT_RECOVERY_MAX_KEYS) return false
    for (const [key, until] of unanswered) if (until <= at) unanswered.delete(key)
    return heldSlots() >= RECEIPT_RECOVERY_MAX_KEYS
  }
  const releaseAdmitting = (key: string): void => {
    const calls = admitting.get(key) ?? 0
    if (calls <= 1) admitting.delete(key)
    else admitting.set(key, calls - 1)
  }
  const running = new Set<string>()
  const receiptKey = (scope: {
    readonly principal: string
    readonly operation: string
    readonly idempotency_key: string
  }) => `${scope.principal}\u0000${scope.operation}\u0000${scope.idempotency_key}`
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
    ) => Promise<ThreadToolResult>,
    signal?: AbortSignal,
  ): Promise<ToolOutput> {
    // #13426: a call its caller already cancelled runs nothing, not even its receipt.
    if (signal?.aborted === true) return output(CANCELLED_BEFORE_START)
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
    let retrying: { readonly error_note: string | null } | undefined
    let admitted = false
    let dispatched = false
    let pending: Promise<ToolOutput | undefined> | undefined
    const begin = async (inspect: boolean): Promise<ToolOutput | undefined> => {
      // Nothing has run yet, so a store that cannot admit the receipt fails the call as data: the store
      // lock held past its wait bound is `overloaded`, any other store failure `internal_error`.
      const key = receiptKey(scope)
      const at = now()
      // The slot is taken before the admission is awaited, so overlapping calls cannot all pass the check.
      if (!recoverable(key, at) && !admitting.has(key) && recoveryFull(at)) {
        return output(
          failure(
            "overloaded",
            `${RECEIPT_RECOVERY_MAX_KEYS} earlier calls on this surface failed before the gateway store answered and may still need recovering; nothing ran.`,
            "Retry those calls under their own idempotency keys, then retry this one.",
            { budget: "receipt_recovery", max_keys: RECEIPT_RECOVERY_MAX_KEYS },
          ),
        )
      }
      let admission: Awaited<ReturnType<typeof store.toolReceiptBegin>>
      if (!inspect) admitting.set(key, (admitting.get(key) ?? 0) + 1)
      try {
        // The lookup only reads; the admission itself reserves an uncertain create for this retry (#14623 H1).
        admission = await store.toolReceiptBegin({
          ...scope,
          now: at,
          args_hash: hashArgs(value),
          ...(inspect ? { inspect: true } : { retry_uncertain: name === "thread_create" }),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const locked = isLockWaitExceeded(error)
        const schema = gatewaySchemaRefusal(error)
        if (!inspect && !locked && schema === undefined) unanswered.set(key, at + GATEWAY_RECEIPT_RETENTION_MS)
        if (isCancelled(signal)) return output(CANCELLED_BEFORE_START)
        if (locked)
          return output(
            failure(
              "overloaded",
              `The gateway store is locked by another process; nothing ran: ${message}`,
              "Wait a few seconds, then retry the call.",
            ),
          )
        if (schema !== undefined) return output({ kind: "error", error: schema })
        return output(
          failure(
            "internal_error",
            `The gateway store could not record the call; nothing ran: ${message}`,
            "Retry the call; if it keeps failing, check the gateway store.",
          ),
        )
      } finally {
        // The slot passes to the key's recovery entry when the failure left one; otherwise it is free again.
        if (!inspect) releaseAdmitting(key)
      }
      // The store committed this key's reservation for a call whose reply was lost, so nothing ran under it: the call
      // resumes as the reservation it found, a recovery keeping its first cause (#14623 review round 2 H1).
      if (admission.kind === "in_progress" && recoverable(key, at) && !running.has(key) && !unsettled.has(key))
        admission =
          admission.recovery === undefined
            ? { kind: "accepted" }
            : { kind: "retry", error_note: admission.recovery.error_note }
      if (admission.kind === "conflict")
        return output(
          failure(
            "idempotency_conflict",
            "The idempotency key was already used with different arguments.",
            "Retry with a new idempotency_key.",
          ),
        )
      if (!inspect || admission.kind === "replay" || admission.kind === "uncertain") unanswered.delete(key)
      if (admission.kind === "replay") {
        const result = currentResult(admission.result as ThreadToolResult)
        return output(name === "thread_create" && result.kind === "ok" ? { ...result, deduplicated: true } : result)
      }
      if (admission.kind === "in_progress") {
        const note = unsettled.get(receiptKey(scope))
        if (note !== undefined)
          return output(
            failure(
              "idempotency_uncertain",
              "The earlier operation may have been delivered.",
              "Read the target transcript before deciding whether to retry.",
              { error_note: note },
            ),
          )
        return output(
          failure(
            "idempotency_in_progress",
            "The same operation is already in progress.",
            "Wait for the earlier call to settle, then retry.",
          ),
        )
      }
      // #14060: a thread_create that failed after the host made its thread may recover by re-running it; the create
      // itself refuses unless it finds that thread (see thread_create). The lookup only notes the recovery; the admission
      // reserves the receipt for this retry alone (#14623 H1), so its answer settles it like a new call's.
      if (admission.kind === "uncertain") {
        if (name !== "thread_create" || !inspect) return output(uncertainFailure(admission.error_note))
        retrying = { error_note: admission.error_note }
      }
      if (admission.kind === "retry") retrying = { error_note: admission.error_note }
      if (inspect) return undefined
      admitted = true
      running.add(key)
      return undefined
    }
    const admit = () => (pending ??= begin(false))
    const ready = async () => {
      if (dispatched) return
      if (isCancelled(signal)) throw NOT_STARTED
      if (receipted && !admitted && (await admit()) !== undefined) throw NOT_STARTED
    }
    // A create that may have made its thread (its open's reply was lost) has no answer yet: its receipt stays uncertain,
    // so a retry under the key runs the create again, which finds that thread or answers uncertain again (#14060). The
    // note keeps the first uncertain answer's cause (#14569); a retry that fails in any way has not settled what the
    // first run made, so its receipt stays uncertain under that same note and its error is never replayed as final.
    const settlement = (
      result: ThreadToolResult,
    ): { readonly result: ThreadToolResult } | { readonly error_note: string } => {
      const undecided =
        name === "thread_create" &&
        result.kind === "error" &&
        (result.error.code === "idempotency_uncertain" || retrying !== undefined)
          ? (retrying?.error_note ?? uncertainNote(result.error))
          : undefined
      return undecided === undefined ? { result } : { error_note: undecided }
    }
    const unrecorded = (what: string) => (settleError: unknown) => {
      unsettled.set(
        receiptKey(scope),
        `${what}, and its receipt could not be recorded: ${settleError instanceof Error ? settleError.message : String(settleError)}`,
      )
    }
    const failed = async (error: unknown): Promise<ToolOutput> => {
      const message = sessionErrorText(error)
      if (admitted)
        await store
          .toolReceiptSettle({ ...scope, now: now(), error_note: message })
          .catch(unrecorded(`the call failed (${message})`))
      if (admitted) running.delete(receiptKey(scope))
      const schema = gatewaySchemaRefusal(error)
      if (schema !== undefined) return output({ kind: "error", error: schema })
      if (message.startsWith("host_unavailable:")) {
        return output(
          failure(
            "host_unavailable",
            `The thread host is unavailable at ${message.slice("host_unavailable:".length)}.`,
            "Retry when the shared Senpi host is running.",
          ),
        )
      }
      if (message.startsWith("unsupported:")) {
        return output(
          failure(
            "unsupported",
            `The target's endpoint does not accept ${message.slice("unsupported:".length)}: that terminal runs an engine from before terminal session controls.`,
            "Update omo where that terminal runs and restart it, or use thread_send and thread_read (tool.thread_send() and tool.thread_read() in an eval cell); thread_list (tool.thread_list() in an eval cell) shows each thread's controls.",
            { command: message.slice("unsupported:".length) },
          ),
        )
      }
      return output(
        failure(
          "internal_error",
          `Thread operation failed: ${message}`,
          "Call thread_list (tool.thread_list() in an eval cell) and retry after checking the target.",
        ),
      )
    }
    // #13426: cancelled before anything mutating left this device. Nothing ran, so the receipt is dropped and the same
    // key runs again; a release the store cannot record leaves the key recoverable instead of uncertain.
    const notStarted = async (): Promise<ToolOutput> => {
      if (pending !== undefined) await pending
      if (admitted && retrying === undefined) {
        const key = receiptKey(scope)
        const released = await store.toolReceiptRelease(scope).catch(() => false)
        if (!released) unanswered.set(key, now() + GATEWAY_RECEIPT_RETENTION_MS)
      } else if (admitted) {
        // A reserved recovery that ran nothing hands the receipt back as it was: uncertain under its first cause.
        await store
          .toolReceiptSettle({ ...scope, now: now(), error_note: retrying?.error_note ?? CANCELLED_NOTE })
          .catch(unrecorded("the recovery was cancelled before it started"))
      }
      if (admitted) running.delete(receiptKey(scope))
      return output(CANCELLED_BEFORE_START)
    }
    // #13426: cancelled after the command left this device. The caller gets its answer now; the key stays held until the
    // run itself settles and then records what it actually did, so a same-key retry waits (in progress) or replays the
    // real outcome. Nothing pretends the sent command was undone.
    const settleAfterCancel = (run: Promise<ThreadToolResult>): void => {
      void run
        .then(
          async (late) => {
            if (receipted)
              await store
                .toolReceiptSettle({ ...scope, now: now(), ...settlement(late) })
                .catch(unrecorded("the call ran after it was cancelled"))
          },
          async (error: unknown) => {
            const refusal = controlRefusalOf(error)
            const message = error instanceof Error ? error.message : String(error)
            if (receipted)
              await store
                .toolReceiptSettle(
                  refusal === undefined
                    ? { ...scope, now: now(), error_note: `the call failed after it was cancelled (${message})` }
                    : { ...scope, now: now(), result: { kind: "error", error: refusal } },
                )
                .catch(unrecorded(`the call failed after it was cancelled (${message})`))
          },
        )
        .finally(() => running.delete(receiptKey(scope)))
    }
    // #13426: the caller may cancel while the receipt is admitted (an await after the first check); nothing has run yet.
    if (isCancelled(signal)) return await notStarted()
    let result: ThreadToolResult
    try {
      // Replay or recover an existing key before doing any work. For a fresh mutation the
      // authoritative, transactional admission waits until its port has finished preparing.
      if (receipted) {
        if (name === "thread_read" || name === "thread_list") {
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
          let current: ThreadHostView
          if (sendTo !== "" && sendTo !== "self" && (await store.sessionOwner(sendTo)) !== null)
            current = PUBLISHED_SEND_VIEW
          else {
            const route = sendTo === "" ? undefined : await replyRoute(options, sendTo)
            current =
              route?.leaves === true ? { ...NO_LOCAL_VIEW } : await view(receipted ? undefined : { offline: true })
            if (route?.read === true) DEVICE_READ.set(current, route.here)
          }
          // Reads own their result once started; mutators claim dispatch at the first write instead.
          if (signal?.aborted === true) throw NOT_STARTED
          if (name === "thread_read" || name === "thread_list") dispatched = true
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
          settleAfterCancel(work)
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
    if (receipted)
      await store.toolReceiptSettle({ ...scope, now: now(), ...settlement(result) }).then((settled) => {
        if (!settled) unrecorded("the call ran")(new Error("this call no longer held its receipt"))
      }, unrecorded("the call ran"))
    running.delete(receiptKey(scope))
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
    parameters: threadToolParamSchemas.thread_create,
    promptGuidelines: [THREAD_FAMILY_PROMPT_GUIDELINES],
    execute: (id: string, args: ThreadCreateInput, signal, _onUpdate, ectx) =>
      execute(
        "thread_create",
        id,
        args,
        ectx,
        async (current, value, operationId, callerId, retrying) =>
          createThread(options, current, value, {
            operationId,
            callerId,
            retrying,
            view: () => view(),
            deliverPrompt: (prompted, target, send, key) =>
              deliverThrough(options, pipeline, prompted, target, send, key, callerId, undefined, {
                authority: "creator",
              }),
            awaitPromptStart: (deliveryId) =>
              awaitPromptStart(
                store,
                deliveryId,
                waitWithinCallBudget(
                  options.firstPromptWaitMs ?? FIRST_PROMPT_START_WAIT_MS,
                  FIRST_PROMPT_START_RESERVE_MS,
                ),
              ),
          }),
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
          withReadParentage(options.store, await readThread(options, current, value, callerId, signal)),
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
        async (current, value, operationId, callerId) => deliver(current, value.thread, value, operationId, callerId),
        signal,
      ),
  }
  const sendAs: ThreadSendAs = async (callerId, args) => {
    const sent = await execute(
      "thread_send",
      `send-as:${args.idempotency_key ?? callerId}`,
      args,
      { sessionManager: { getSessionId: () => callerId } },
      async (current, value, operationId, id) => deliver(current, value.thread, value, operationId, id),
    )
    return sent.details.result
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
          deliver(current, value.thread, value, operationId, id, undefined, { notice: notice.notice }),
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
          // A close retires the thread (dev's #15211); what this device's gateway holds for one nothing live holds is
          // answered first (#14648).
          return await closeLocated(
            located,
            value,
            { sessions: options.sessionsDirectory?.(), now: () => options.store.now() },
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
          deliver(
            current,
            value.thread,
            value,
            operationId,
            callerId,
            value.match === "fuzzy" ? "fuzzy" : "exact_name",
          ),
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
        async (current, value, _operationId, callerId) => {
          const located = await locateControl(options, current, value.thread, value.all_scope, callerId)
          if (located.kind === "error") return located.result
          if (located.kind === "not_live") return NOT_LIVE
          return await setModelOn(located.control, value.model, value.provider)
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
  const dispose = () => {
    pipeline.dispose()
    unanswered.clear()
  }
  return {
    tools: [create, list, read, send, interrupt, close, handoff, rename, setModel, setReasoning, archive].map((tool) =>
      withThreadRenderers({
        ...tool,
        permissionParser: tool.permissionParser ?? threadToolPermission(tool.name, options),
      }),
    ),
    sendAs,
    notices,
    dispose,
  }

  /**
   * Where a send's address points: a session on another device (its account listing row), or a session this device
   * holds, resolved through the send address book under the scope the address resolved with. A registered exact id
   * (`PUBLISHED_SEND_VIEW`) skips the address book; the engine validates its one endpoint.
   */
  async function locate(
    current: ThreadHostView,
    address: string,
    allScope: boolean | undefined,
    callerId: string,
    match: "exact" | "fuzzy" = "exact",
  ): Promise<DeliveryTarget | { readonly kind: "error"; readonly result: ThreadToolResult }> {
    const scope = allScope
    const refuse = (error: ThreadToolFailure) => ({
      kind: "error" as const,
      result: { kind: "error", error } as ThreadToolResult,
    })
    // Amendment A4.3.1 of #13037: a send approved as a reply resolves on the device the consumed delivery came from, before
    // this device's own entries and before any other listing match, whether the sender is named by id or by stated name.
    const senders = match === "exact" ? consumedSendersOf(options, address) : []
    const here =
      match === "exact" && DEVICE_READ.has(current) ? DEVICE_READ.get(current) : await thisDeviceOf(options, senders)
    if (typeof here === "object") return refuse(here)
    const replyTo = replySender(address, senders, here)
    if (replyTo !== undefined && "code" in replyTo) return refuse(replyTo)
    const replyHere = replyTo !== undefined && replyTo.device === undefined
    const localFor = sendBookFor(options, current)
    const context = (local: readonly ThreadAddressEntry[], account = true) => ({
      remote: account ? options.remote : undefined,
      callerWorkspaceRoot: options.callerWorkspaceRoot(),
      local,
      ...(match === "fuzzy" ? {} : { localFor }),
      callerId,
    })
    if (replyTo?.device !== undefined) {
      const resolved = await resolveAddress(context([]), address, {
        pin: { device: replyTo.device, thread: replyTo.session_id },
      })
      if (resolved.kind === "error") return refuse(resolved)
      const mismatch = replyTargetMismatch(options, address, resolved.entry, here)
      if (mismatch !== undefined) return refuse(mismatch)
      if (resolved.where.kind === "device") return { kind: "remote", row: resolved.where.row }
    }
    if (current === PUBLISHED_SEND_VIEW) {
      // A reply approved by the sender's stated name must still land on that sender, not on a published thread that happens to carry the same spelling as its id.
      const mismatch = replyTargetMismatch(
        options,
        address,
        {
          thread_id: address,
          name: address,
          status: "live",
          cwd: "",
          created_at: "",
          updated_at: null,
        },
        here,
      )
      if (mismatch !== undefined) return refuse(mismatch)
      return { kind: "local", thread_id: address, all_scope: replyHere ? true : scope }
    }
    // Decision 0027: ONE resolver over this device's book and the account's other devices (resolveAddress, which takes
    // <device>/<thread> too); where it resolved says which transport carries the send.
    const entries = match === "fuzzy" ? toThreadAddressEntries(addressBook(options, current)) : localFor(address)
    // A reply to a sender on this device resolves among this device's entries only (A4.3.1), and only by the sender's
    // exact id or stated name: an id prefix never turns an approved reply into a send to another thread. A send never
    // targets its own caller, so an id prefix is resolved without it (UUIDv7 ids share 8 hex characters for ~65 s).
    let resolved =
      replyTo === undefined
        ? await resolveAddress(context(entries), address, {
            all_scope: scope,
            match,
            probe: true,
            id_prefix: { exclude: callerId },
          })
        : await resolveAddress(context(entries, false), address, { all_scope: scope, id_prefix: false })
    // The reply grant: a consumed delivery's sender on this device is answered without all_scope even when it runs in
    // another workspace. Only a scoped refusal is widened, and the widened hit must still be that sender
    // (replyTargetMismatch below), so the grant reaches no other session and lasts as long as the reply allowance.
    let widened = replyHere && resolved.kind === "error" && resolved.code === "scope_denied"
    if (widened)
      resolved = await resolveAddress(context(entries, false), address, { all_scope: true, id_prefix: false })
    // #14048: a delivery id without a device part (`rpc:local/<id>`, a bare row id) proves no device: another device's
    // delivery arrives that way when the connection that admitted it declared no remote origin. A sender this device does
    // not hold is then looked up account-wide (exact id or name only, never an id prefix), and the reply goes only to the
    // session its durable id names, on the one device that lists it: with no device to pin, a copy of that id on a second
    // device makes the sender ambiguous.
    if (replyTo !== undefined && resolved.kind === "error" && resolved.code === "not_found") {
      resolved = await resolveAddress(context(entries), address, {
        all_scope: scope,
        match,
        probe: true,
        id_prefix: false,
        unique_holder: true,
      })
      if (resolved.kind === "ok" && resolved.where.kind === "device") {
        if (resolved.thread !== replyTo.session_id) return refuse(replyTargetFailure(address, resolved.entry))
        return { kind: "remote", row: resolved.where.row }
      }
    }
    // A stated name no session on this device or the account carries any more (the sender renamed itself, or its session
    // file records no name) is answered through the sender's recorded id, so a reply by name reaches it as a reply by id
    // does. A name another session carries, here or on another device, resolved above and is refused there.
    if (replyHere && resolved.kind === "error" && resolved.code === "not_found" && address !== replyTo.session_id) {
      const byId = await resolveAddress(context(localFor(replyTo.session_id), false), replyTo.session_id, {
        all_scope: true,
        id_prefix: false,
      })
      if (byId.kind === "ok") {
        resolved = byId
        widened = true
      }
    }
    if (resolved.kind === "error") return refuse(resolved)
    // The allowance approved this send as a reply to a consumed delivery's sender (by id or stated name): deliver only when
    // the address resolves to that sender on that sender's device, else refuse by name without sending (decision 0027
    // section 6, A4.3.1).
    const mismatch = replyTargetMismatch(options, address, resolved.entry, here)
    if (mismatch !== undefined) return refuse(mismatch)
    if (resolved.where.kind === "device") return { kind: "remote", row: resolved.where.row }
    return { kind: "local", thread_id: resolved.thread, all_scope: widened ? true : (resolved.all_scope ?? scope) }
  }

  async function deliver(
    current: ThreadHostView,
    address: string,
    value: ThreadSendInput | ThreadHandoffInput,
    idempotencyKey: string,
    callerId: string,
    resolvedBy?: "exact_name" | "fuzzy",
    envelope?: DeliveryEnvelopeMarks,
  ): Promise<ThreadToolResult> {
    const target = await locate(current, address, value.all_scope, callerId, resolvedBy === "fuzzy" ? "fuzzy" : "exact")
    if (target.kind === "error") return target.result
    return await deliverThrough(
      options,
      pipeline,
      current,
      target,
      value,
      idempotencyKey,
      callerId,
      resolvedBy,
      envelope,
    )
  }
}

/**
 * The one send: the resolved target, the caller as the gateway names it (`session:<durable id>`, its name, turn and
 * cause), the text and mode go through the delivery pipeline, whose transport the target's kind picks. Both transports
 * answer the same result (#13006): the delivery outcome, its `delivery_id` and the lane it took (`effective_mode`) are
 * reported the same way whatever carried it; a gateway row's `message_seq` exists only for a session
 * this device holds (an unreachable one is `queued_offline`, the row is durable), and `device` only names another one.
 * A chain may come back to a session it passed; only a session sending to itself is refused `loop_detected`. Answers
 * may also travel through thread_read.
 */
async function deliverThrough(
  options: ThreadToolSurfaceOptions,
  pipeline: DeliveryPipeline,
  current: ThreadHostView,
  target: DeliveryTarget,
  value: ThreadSendInput | ThreadHandoffInput,
  idempotencyKey: string,
  callerId: string,
  resolvedBy: "exact_name" | "fuzzy" | undefined,
  envelope: DeliveryEnvelopeMarks = {},
): Promise<ThreadToolResult> {
  if (callerId === UNKNOWN_CALLER)
    return failure(
      "caller_context_missing",
      "A gateway send needs the calling session's durable id.",
      "Retry from a session that passes its execution context.",
    )
  const sessions = options.sessionsDirectory?.()
  if (target.kind === "local" && sessions !== undefined) {
    const live = current.sessions.some(
      (session) => (session.durableSessionId ?? session.sessionId) === target.thread_id,
    )
    const retired = live ? retirementOf(sessions, target.thread_id) : retirementHere(sessions, target.thread_id)
    if (retired !== undefined) return retiredFailure(target.thread_id, retired)
  }
  const turn = options.callerTurnId?.()
  const cause = options.callerCause?.()
  const name = options.callerName?.()?.trim()
  const inboundHop = options.callerChainHop?.()
  const sent = await pipeline.deliver({
    sender: {
      kind: "session",
      durable_id: callerId,
      ...(name === undefined || name === "" ? {} : { name }),
      ...(turn === undefined ? {} : { turn_id: turn }),
      ...(cause === undefined ? {} : { cause_delivery_id: cause }),
    },
    caller_id: callerId,
    target,
    text: value.message,
    mode: value.delivery ?? DEFAULT_THREAD_DELIVERY,
    ...(value.expected_turn_id === undefined ? {} : { expected_turn_id: value.expected_turn_id }),
    idempotency_key: idempotencyKey,
    ...("collapse_key" in value && value.collapse_key !== undefined ? { collapse_key: value.collapse_key } : {}),
    args: value,
    ...(inboundHop === undefined || inboundHop <= 0 ? {} : { inbound_hop: inboundHop }),
    ...(envelope.authority === undefined ? {} : { authority: envelope.authority }),
    ...(envelope.notice === undefined ? {} : { notice: envelope.notice }),
  })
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
 * Registers the eleven tools, and with `pi.on` the store extensions' session tools at each `session_start`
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

type ConsumedSender = { readonly session_id: string; readonly device?: string }

/**
 * This device's own id, read only when a consumed sender names a device: a sender naming it is a sender on this device.
 * A failed read is a typed host_unavailable, never undefined: without the id a sender on this device cannot be told from
 * one on another device, and guessing "another device" would route a local reply through the relay (#13218 review).
 */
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

async function thisDeviceOf(
  options: ThreadToolSurfaceOptions,
  senders: readonly ConsumedSender[],
): Promise<string | undefined | ThreadToolFailure> {
  if (options.remote === undefined || !senders.some((sender) => sender.device !== undefined)) return undefined
  const unavailable = (reason: string) =>
    threadToolFailure(
      "host_unavailable",
      "This device's id could not be read, so a reply to a sender named by its device cannot be routed; nothing was sent.",
      "Retry when the device service is reachable.",
      {
        devices: [...new Set(senders.flatMap((sender) => (sender.device === undefined ? [] : [sender.device])))],
        reason,
      },
    )
  try {
    // #14226: the read is cut by what is left of the call's budget, not only by the device client's own deadline.
    const listed = await withinCallBudget(accountDevices(options.remote.client))
    if (listed === undefined) return unavailable("request_timeout")
    return listed.here ?? undefined
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error))
  }
}

/**
 * Whether `address` is an approved reply to a consumed sender on another device, or names such senders ambiguously
 * (`leaves`), with this device's id as read for that decision (`here`, when `read`), which `locate` reuses.
 */
async function replyRoute(
  options: ThreadToolSurfaceOptions,
  address: string,
): Promise<{
  readonly leaves: boolean
  readonly read: boolean
  readonly here?: string | undefined | ThreadToolFailure
}> {
  const senders = consumedSendersOf(options, address)
  if (!senders.some((sender) => sender.device !== undefined)) return { leaves: false, read: false }
  const here = await thisDeviceOf(options, senders)
  // An unreadable device id takes no local listing either: the send answers that failure (sendTarget) before any route.
  if (typeof here === "object") return { leaves: true, read: true, here }
  const replyTo = replySender(address, senders, here)
  return { leaves: replyTo !== undefined && ("code" in replyTo || replyTo.device !== undefined), read: true, here }
}

/**
 * The one consumed sender a reply addresses, its device absent for this device; undefined when the send is no reply. One
 * session id stated from two devices, or one name stated by two senders, is ambiguous_target: none is picked.
 */
function replySender(
  address: string,
  senders: readonly ConsumedSender[],
  here: string | undefined,
): { readonly session_id: string; readonly device: string | undefined } | ThreadToolFailure | undefined {
  const distinct = new Map<string, { readonly session_id: string; readonly device: string | undefined }>()
  for (const sender of senders) {
    const device = otherDevice(sender.device, here)
    distinct.set(JSON.stringify([sender.session_id, device ?? null]), { session_id: sender.session_id, device })
  }
  const found = [...distinct.values()]
  if (found.length <= 1) return found[0]
  return threadToolFailure(
    "ambiguous_target",
    `"${address}" names more than one sender of this run's deliveries; none was picked.`,
    "Send to the intended thread as a normal send, by its id.",
    {
      candidates: found.map((sender) => ({
        thread: sender.session_id,
        ...(sender.device === undefined ? {} : { device: sender.device }),
      })),
    },
  )
}
