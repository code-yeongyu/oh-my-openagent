import { log } from "@oh-my-opencode/utils"

import type { TaskRecord } from "../state"
import type { LifecycleContext } from "./context"
import { retriesDisposed } from "./deferred-revival"
import {
  CANCEL_UNCONFIRMED_BOUND_MS,
  ownsPendingStop,
  type HostSessionCancelDriver,
  type HostSessionCancelSink,
  type HostSessionEnd,
} from "./host-session"
import { endHostSessionChild, inFlightHostSessionEnd } from "./host-session-end"

const NOT_STARTED: HostSessionEnd = { kind: "not_ended", reason: "driver_start" }
const LATE_ENDED: HostSessionEnd = { kind: "ended", via: "close_session" }

export function driveHostSessionCancel(
  context: LifecycleContext,
  record: TaskRecord,
  sink: HostSessionCancelSink,
): HostSessionCancelDriver {
  let finished = false
  let currentPass: Promise<HostSessionEnd> | undefined
  let wakeSleep: (() => void) | undefined
  let queuedRetry: PromiseWithResolvers<HostSessionEnd> | undefined
  let lastEnd: HostSessionEnd = NOT_STARTED

  const stillOurs = (): boolean => sink.active() && ownsPendingStop(record, context.store.load(record.task_id))

  const retryNow = (): Promise<HostSessionEnd> => {
    if (finished) return Promise.resolve(lastEnd)
    if (currentPass !== undefined) return currentPass
    if (queuedRetry !== undefined) return queuedRetry.promise
    queuedRetry = Promise.withResolvers<HostSessionEnd>()
    const waiter = queuedRetry.promise
    wakeSleep?.()
    return waiter
  }

  void runDriver(context, record, sink, {
    stillOurs,
    setPass: (pass) => {
      currentPass = pass
    },
    setWake: (wake) => {
      wakeSleep = wake
    },
    takeRetryWaiter: () => {
      const waiter = queuedRetry
      queuedRetry = undefined
      return waiter
    },
    hasPendingRetry: () => queuedRetry !== undefined,
    recordEnd: (end) => {
      lastEnd = end
    },
    markFinished: () => {
      finished = true
      const waiter = queuedRetry
      queuedRetry = undefined
      waiter?.resolve(lastEnd)
    },
  }).catch((error: unknown) => {
    log("senpi-task host session cancel driver failed", { taskId: record.task_id, error: String(error) })
  })

  return { retryNow }
}

type DriverHooks = {
  readonly stillOurs: () => boolean
  readonly setPass: (pass: Promise<HostSessionEnd> | undefined) => void
  readonly setWake: (wake: (() => void) | undefined) => void
  readonly takeRetryWaiter: () => PromiseWithResolvers<HostSessionEnd> | undefined
  readonly hasPendingRetry: () => boolean
  readonly recordEnd: (end: HostSessionEnd) => void
  readonly markFinished: () => void
}

async function runDriver(
  context: LifecycleContext,
  record: TaskRecord,
  sink: HostSessionCancelSink,
  hooks: DriverHooks,
): Promise<void> {
  const unconfirmedAtMs = context.now() + Math.max(0, sink.remainingUnconfirmedMs ?? CANCEL_UNCONFIRMED_BOUND_MS)
  let unconfirmedNotified = record.cancel_requested?.unconfirmed_at !== undefined
  const lateConfirmed = Promise.withResolvers<boolean>()
  let hasPending = false
  let confirmedLate = false

  const watchPending = (settled: Promise<boolean>): void => {
    hasPending = true
    void settled.then(
      (closed) => {
        if (!closed) return
        confirmedLate = true
        lateConfirmed.resolve(true)
      },
      () => undefined,
    )
  }
  if (sink.pendingConfirm !== undefined) watchPending(sink.pendingConfirm)

  const notifyUnconfirmed = (end: HostSessionEnd): void => {
    if (unconfirmedNotified || !hooks.stillOurs()) return
    unconfirmedNotified = true
    sink.onUnconfirmed?.(
      end.kind === "pending" ? "close_pending" : end.kind === "not_ended" ? end.reason : "unconfirmed",
    )
  }

  const sleepCancellable = async (ms: number): Promise<"elapsed" | "woken" | "settled"> => {
    if (confirmedLate) return "settled"
    if (hooks.hasPendingRetry()) return "woken"
    const wake = Promise.withResolvers<"woken">()
    hooks.setWake(() => wake.resolve("woken"))
    const wait = context.hostRetry.wait(ms).then(() => "elapsed" as const)
    const races: Array<Promise<"elapsed" | "woken" | "settled">> = [wait, wake.promise]
    if (hasPending) {
      races.push(lateConfirmed.promise.then(() => "settled" as const))
    }
    try {
      return await Promise.race(races)
    } finally {
      hooks.setWake(undefined)
    }
  }

  try {
    const existing = inFlightHostSessionEnd(context, record)
    if (existing !== undefined) hooks.setPass(existing)
    let end: HostSessionEnd =
      existing === undefined
        ? NOT_STARTED
        : await Promise.race([existing.catch(() => NOT_STARTED), lateConfirmed.promise.then(() => LATE_ENDED)])
    hooks.setPass(undefined)
    hooks.recordEnd(end)
    if (end.kind === "pending") watchPending(end.settled)

    if (!confirmedLate && end.kind !== "ended" && context.now() >= unconfirmedAtMs) notifyUnconfirmed(end)

    for (const backoffMs of context.hostRetry.deferredRetryBackoffMs) {
      if (!hooks.stillOurs()) return
      if (confirmedLate || end.kind === "ended") return await sink.ended()

      const now = context.now()
      const crossesBound = !unconfirmedNotified && now < unconfirmedAtMs && now + backoffMs >= unconfirmedAtMs
      if (crossesBound) {
        const toBoundMs = Math.max(0, unconfirmedAtMs - now)
        const firstStep = await sleepCancellable(toBoundMs)
        if (!hooks.stillOurs()) return
        if (firstStep === "settled") return await sink.ended()
        if (firstStep === "elapsed") {
          notifyUnconfirmed(end)
          const remainingMs = Math.max(0, backoffMs - toBoundMs)
          if (remainingMs > 0) {
            const restStep = await sleepCancellable(remainingMs)
            if (!hooks.stillOurs()) return
            if (restStep === "settled") return await sink.ended()
          }
        }
      } else {
        const step = await sleepCancellable(backoffMs)
        if (!hooks.stillOurs()) return
        if (step === "settled") return await sink.ended()
      }

      if (!hooks.stillOurs()) return
      if (confirmedLate) return await sink.ended()
      const waiter = hooks.takeRetryWaiter()
      const pass = Promise.race([endOnce(context, record, sink.active), lateConfirmed.promise.then(() => LATE_ENDED)])
      hooks.setPass(pass)
      end = await pass
      hooks.setPass(undefined)
      hooks.recordEnd(end)
      if (end.kind === "pending") watchPending(end.settled)
      if (confirmedLate || end.kind === "ended") {
        if (hooks.stillOurs()) await sink.ended()
        waiter?.resolve(end.kind === "ended" ? end : LATE_ENDED)
        return
      }
      if (context.now() >= unconfirmedAtMs) notifyUnconfirmed(end)
      waiter?.resolve(end)
    }

    if (!hooks.stillOurs()) return
    if (confirmedLate || end.kind === "ended") return await sink.ended()
    if (hasPending) finishOnLateClose(record, lateConfirmed.promise, sink, hooks.stillOurs)
    if (context.now() >= unconfirmedAtMs) notifyUnconfirmed(end)
  } finally {
    hooks.markFinished()
    if (!retriesDisposed(context)) sink.settle()
  }
}

async function endOnce(context: LifecycleContext, record: TaskRecord, active: () => boolean): Promise<HostSessionEnd> {
  try {
    return await endHostSessionChild(context, record, active)
  } catch (error) {
    log("senpi-task host session end pass failed", { taskId: record.task_id, error: String(error) })
    return { kind: "not_ended", reason: "end_failed" }
  }
}

function finishOnLateClose(
  record: TaskRecord,
  settled: Promise<boolean>,
  sink: HostSessionCancelSink,
  stillOurs: () => boolean,
): void {
  void settled
    .then(async (closed) => {
      if (!closed || !stillOurs()) return
      await sink.ended()
    })
    .catch((error: unknown) => {
      log("senpi-task late host session close could not finish its cancel", {
        taskId: record.task_id,
        error: String(error),
      })
    })
}
