import { sessionFailure } from "./failure"
import { randomUUID } from "node:crypto"
import { TOOL_CALL_BUDGET_MS, unlessAborted, withCallDeadline } from "../../../call-budget/call-deadline"
import { gatewaySchemaRefusal } from "../../errors"
import { type Static } from "typebox"
import { parseThreadParams, threadToolParamSchemas, type ThreadToolResult } from "../../contracts"
import { ThreadsUnload } from "../../../omo-sdk/contract/inputs/threads-control"
import { withClosedRows } from "../../remote/closed-rows"
import { isReadCursor } from "../../../../../../omo-native/bin/lib/thread-read-cursor.js"
import { invalidReadCursor } from "../../reader"
import { viewForSend } from "../../sdk-send"
import { createGatewayServices } from "../../tools/gateway-services"
import { readReceipt } from "../../remote/lazy-ops"
import { sessionErrorText } from "../../tools/session-error"
import type { HostEnsureFailure } from "../../wake/host-ensure"
import { controlRefusalOf } from "../../control/port"
import { CANCELLED_BEFORE_START, createReceipts, type Retrying, withReceiptExpiry } from "../../control/receipts"
import { type ThreadHostView, type ThreadHostViewRequest, type ThreadToolSurfaceOptions } from "../../tools/ports"
import { failure, hostView } from "../../tools/internals"
import { releasedOnAbort } from "./remote-abort"
/** #13426: read through a call, so a check after an await is not narrowed away by an earlier one. */
const isCancelled = (signal: AbortSignal | undefined): boolean => signal?.aborted === true

/** #13426: thrown inside a call that was cancelled before its side effect started. */
const NOT_STARTED = Symbol("thread-tool-not-started")
const operationSchemas = { ...threadToolParamSchemas, thread_unload: ThreadsUnload }

/** #13426: the caller cancelled the call while it ran; what it already sent may have reached the thread. */
const CANCELLED_WHILE_RUNNING = failure(
  "cancelled",
  "The call was cancelled while it ran; what it already sent may have reached the thread.",
  "Read the thread (tool.thread_read() in an eval cell) before calling it again.",
)

export function createSessionExecution(
  surface: ThreadToolSurfaceOptions,
  operator?: { readonly uid: number | string },
) {
  // One ledger of the threads these tools closed on other devices, read by every tool through the remote surface (#14170).
  // #14910: these tools carry the local-file permission shortcut, so an id approved from a session file here stays here.
  const options = {
    ...surface,
    ...(operator === undefined ? { sessionFileApprovesHere: true as const } : {}),
    ...(surface.remote === undefined ? {} : { remote: releasedOnAbort(withClosedRows(surface.remote)) }),
  }
  const { store, pipeline } = createGatewayServices(options, () => view({ offline: true }))
  const now = options.now ?? store.now
  async function view(
    request?: ThreadHostViewRequest,
    notStarted?: (failure: HostEnsureFailure) => void,
  ): Promise<ThreadHostView> {
    // An offline view reads nothing live, so it needs no host (omo#15650: only a live view ensures one).
    if (request?.offline !== true) {
      const failure = await options.ensureHost?.()
      if (failure !== undefined) notStarted?.(failure)
    }
    return hostView(options, request)
  }
  // Every receipted call is admitted, replayed and settled by the thread core's one receipt protocol (#14995).
  const receipts = createReceipts(store, now, options.onUnexpected)
  async function execute<T extends keyof typeof operationSchemas>(
    name: T,
    callId: string | undefined,
    args: unknown,
    callerId: string,
    sideEffect: (
      view: ThreadHostView,
      value: Static<(typeof operationSchemas)[T]>,
      operationId: string,
      callerId: string,
      retrying: { readonly error_note: string | null } | undefined,
    ) => Promise<ThreadToolResult>,
    signal?: AbortSignal,
    receiptInput?: unknown,
  ): Promise<ThreadToolResult> {
    // #13426: a call its caller already cancelled runs nothing, not even its receipt.
    if (signal?.aborted === true) return CANCELLED_BEFORE_START
    const parsed = parseThreadParams(operationSchemas[name], args, operator === undefined ? { tool: name } : undefined)
    if (parsed.kind === "error") return parsed as ThreadToolResult
    const value = parsed.value as Static<(typeof operationSchemas)[T]>
    if (name === "thread_read" && "cursor" in value && typeof value.cursor === "string" && !isReadCursor(value.cursor))
      return invalidReadCursor()
    if (
      name === "thread_read" &&
      "delivery_id" in value &&
      typeof value.delivery_id === "string" &&
      "thread" in value &&
      typeof value.thread === "string"
    ) {
      // This branch precedes view()/ensureHost and the read tool's own receipt admission.
      try {
        const request = readReceipt(
          store,
          options.remote,
          callerId,
          value.thread,
          value.delivery_id,
          now(),
          operator === undefined ? undefined : `cli:${operator.uid}`,
        )
        if (signal === undefined) return await request
        const receipt = await unlessAborted(request, signal)
        return receipt === undefined ? CANCELLED_BEFORE_START : receipt.value
      } catch (error) {
        const schema = gatewaySchemaRefusal(error)
        return schema === undefined
          ? failure(
              "internal_error",
              "The delivery receipt could not be read.",
              "Read the receipt again before resending.",
            )
          : { kind: "error", error: schema }
      }
    }
    const explicitKey =
      "idempotency_key" in value ? (value as { idempotency_key?: string }).idempotency_key?.trim() : undefined
    const scope = {
      principal: operator === undefined ? `session:${callerId}` : `cli:${operator.uid}`,
      operation: name,
      idempotency_key:
        explicitKey !== undefined && explicitKey.length > 0 ? explicitKey : `call:${callId ?? randomUUID()}`,
    }
    // A send owns its idempotency: the gateway engine's receipt is written in the delivery's own
    // transaction and answers a lost ACK with `idempotency_uncertain` + the row state.
    const receipted =
      (callId !== undefined || Boolean(explicitKey)) && !(name === "thread_send" || name === "thread_handoff")
    // An earlier run under this key failed after it may have acted: only thread_create may run again, and it decides (#14060).
    let retrying: Retrying
    let admitted = false
    let dispatched = false
    let pending: Promise<ThreadToolResult | undefined> | undefined
    const budget = new AbortController()
    const effectiveSignal = signal === undefined ? budget.signal : AbortSignal.any([signal, budget.signal])
    // The lookup only reads; the admission itself reserves an uncertain create for this retry (#14623 H1).
    // One receipt book, two projections (#14951): a key the SDK's caller named is that caller's contract until its receipt
    // expires, so the SDK's answers carry receipt_expires_at; the thread tools keep their shipped answer.
    const explicit = operator !== undefined && explicitKey !== undefined && explicitKey.length > 0
    let expiresAt: number | undefined
    const begin = async (inspect: boolean): Promise<ThreadToolResult | undefined> => {
      const admission = await receipts.admit(scope, receiptInput ?? value, {
        inspect,
        explicit,
        cancelled: () => isCancelled(effectiveSignal),
      })
      if (admission.kind === "answer") return admission.result
      if (admission.retrying !== undefined) retrying = admission.retrying
      if (!inspect) {
        admitted = true
        expiresAt = admission.expires_at
      }
      return undefined
    }
    const admit = () => (pending ??= begin(false))
    const ready = async () => {
      if (dispatched) return
      if (isCancelled(effectiveSignal)) throw NOT_STARTED
      if (receipted && !admitted && (await admit()) !== undefined) throw NOT_STARTED
      if (isCancelled(effectiveSignal)) throw NOT_STARTED
    }
    // omo#14376: why the host ensure this call ran started no host; a device_unavailable that follows is answered with it.
    let ensureFailure: HostEnsureFailure | undefined
    const failed = async (error: unknown): Promise<ThreadToolResult> => {
      const message = sessionErrorText(error)
      if (admitted) await receipts.fail(scope, error)
      return sessionFailure(error, message, scope.idempotency_key, ensureFailure, options.onUnexpected)
    }
    // #13426: cancelled before anything mutating left this device. Nothing ran, so the receipt is dropped and the same
    // key runs again; a release the store cannot record leaves the key recoverable instead of uncertain.
    const notStarted = async (): Promise<ThreadToolResult> => {
      if (pending !== undefined) await pending
      if (admitted) await receipts.abandon(scope, retrying)
      return CANCELLED_BEFORE_START
    }
    const timedOutBeforeDispatch = (): ThreadToolResult =>
      failure(
        "device_unavailable",
        "The thread operation timed out before dispatch.",
        "Retry the call; check thread_list (tool.thread_list() in an eval cell) or address <device>/<thread> directly.",
        { reason: "call_budget_exceeded", effect: "none" },
      )
    const notStartedResult = async (): Promise<ThreadToolResult> => {
      const abandoned = await notStarted()
      return budget.signal.aborted && !isCancelled(signal) ? timedOutBeforeDispatch() : abandoned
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
      // A send takes nothing live as the offline case: its view never raises device_unavailable.
      // A reply whose sender is on another device resolves there alone (A4.3.1), so it takes no local listing.
      const sendTo = name === "thread_send" && "thread" in value && typeof value.thread === "string" ? value.thread : ""
      // #13427: enforce TOOL_CALL_BUDGET_MS as a hard safety-net timer (slightly past the inner deadline so budget-aware
      // operations still report their specific refusal first, while any unbounded listing/lookup/RPC leg settles typed
      // instead of hanging forever). Account for explicit wait_ms on thread_read / graceful thread_close.
      const requestedWaitMs =
        "wait_ms" in value && typeof value.wait_ms === "number" && Number.isFinite(value.wait_ms) && value.wait_ms > 0
          ? value.wait_ms
          : 0
      const budgetTimer = setTimeout(
        () => {
          budget.abort(new DOMException("The thread operation exceeded the call budget.", "TimeoutError"))
        },
        TOOL_CALL_BUDGET_MS + requestedWaitMs + 500,
      )
      ;(budgetTimer as { unref?: () => void }).unref?.()
      // omo#14130: the call's one budget (call-deadline.ts) starts before its view, so the view's reads count against it.
      try {
        const work = withCallDeadline(
          Date.now() + TOOL_CALL_BUDGET_MS,
          async () => {
            const current =
              sendTo !== ""
                ? await viewForSend(options, sendTo, () => view({ offline: true }))
                : await view(receipted ? undefined : { offline: true }, (failure) => {
                    ensureFailure = failure
                  })
            // Reads own their result once started; mutators claim dispatch at the first write instead.
            if (isCancelled(effectiveSignal)) throw NOT_STARTED
            if (name === "thread_read" || name === "thread_list") dispatched = true
            return await sideEffect(current, value, scope.idempotency_key, callerId, retrying)
          },
          signal,
          () => {
            if (!dispatched && isCancelled(effectiveSignal)) throw NOT_STARTED
            dispatched = true
          },
          ready,
        )
        const settled = await unlessAborted(work, effectiveSignal)
        if (settled === undefined) {
          const timedOutByBudget = budget.signal.aborted && !isCancelled(signal)
          if (!dispatched) return await notStartedResult()
          if (receipted) receipts.settleLate(scope, work, retrying)
          if (effectiveSignal.reason?.name === "TimeoutError" && name !== "thread_read" && name !== "thread_list")
            return failure(
              "idempotency_uncertain",
              "The call passed its deadline after dispatch; its effect may have landed.",
              "Check the original receipt before retrying.",
              ...(timedOutByBudget ? [{ reason: "call_budget_exceeded" }] : []),
            )
          if (timedOutByBudget)
            return failure(
              "device_unavailable",
              "The thread operation timed out.",
              "Retry the call; if it repeats, call thread_list (tool.thread_list() in an eval cell) or address <device>/<thread>.",
              { reason: "call_budget_exceeded" },
            )
          return CANCELLED_WHILE_RUNNING
        }
        result = settled.value
      } finally {
        clearTimeout(budgetTimer)
      }
    } catch (error) {
      if (!dispatched && isCancelled(effectiveSignal)) return await notStartedResult()
      // A transport may translate an admission refusal into its own failure. The receipt wins.
      const prior = pending === undefined ? undefined : await pending
      if (prior !== undefined) return prior
      if (error === NOT_STARTED) return await notStartedResult()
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
    return explicit && expiresAt !== undefined ? withReceiptExpiry(result, expiresAt) : result
  }

  return {
    execute,
    options,
    pipeline,
    view,
    dispose: () => {
      pipeline.dispose()
      receipts.dispose()
    },
  }
}
export type SessionExecution = ReturnType<typeof createSessionExecution>
