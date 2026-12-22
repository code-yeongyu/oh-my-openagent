import { log } from "@oh-my-opencode/utils"

import type { TaskRecord } from "../state"
import type { LifecycleContext } from "./context"
import { retriesDisposed } from "./deferred-revival"
import { ownsPendingStop, type HostSessionCancelSink, type HostSessionEnd } from "./host-session"
import { endHostSessionChild, inFlightHostSessionEnd } from "./host-session-end"

/**
 * Re-drive an unconfirmed stop, including a stop whose attachment could not end the session.
 * A late success can finish the cancel early; a refusal still observes the whole backoff (#11793).
 * The durable obligation survives exhaustion. A driver never publishes after its owner shuts down.
 */
export function driveHostSessionCancel(
  context: LifecycleContext,
  record: TaskRecord,
  sink: HostSessionCancelSink,
): void {
  void runDriver(context, record, sink).catch((error: unknown) => {
    log("senpi-task host session cancel driver failed", { taskId: record.task_id, error: String(error) })
  })
}

async function runDriver(context: LifecycleContext, record: TaskRecord, sink: HostSessionCancelSink): Promise<void> {
  const stillOurs = () => sink.active() && ownsPendingStop(record, context.store.load(record.task_id))
  // Monotonic confirmation latch across the whole driver (#17468): tracks any in-flight handle
  // close AND every pending close returned by retry passes so a late confirmation arriving after
  // retry #1 starts is never overwritten or lost.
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
  try {
    // The caller just ran a pass: start by waiting, joining only a close it left in flight.
    const existing = inFlightHostSessionEnd(context, record)
    let end: HostSessionEnd =
      existing === undefined
        ? NOT_STARTED
        : await Promise.race([existing.catch(() => NOT_STARTED), lateConfirmed.promise.then(() => LATE_ENDED)])
    if (end.kind === "pending") watchPending(end.settled)
    for (const backoffMs of context.hostRetry.deferredRetryBackoffMs) {
      if (!stillOurs()) return
      if (confirmedLate || end.kind === "ended") return await sink.ended()
      const wait = context.hostRetry.wait(backoffMs)
      if (hasPending && (await settledFirst(lateConfirmed.promise, wait))) {
        if (stillOurs()) await sink.ended()
        return
      }
      await wait
      if (!stillOurs()) return
      if (confirmedLate) return await sink.ended()
      end = await Promise.race([endOnce(context, record, sink.active), lateConfirmed.promise.then(() => LATE_ENDED)])
      if (end.kind === "pending") watchPending(end.settled)
    }
    if (!stillOurs()) return
    if (confirmedLate || end.kind === "ended") return await sink.ended()
    if (hasPending) finishOnLateClose(record, lateConfirmed.promise, sink, stillOurs)
  } finally {
    if (!retriesDisposed(context)) sink.settle()
  }
}

const NOT_STARTED: HostSessionEnd = { kind: "not_ended", reason: "driver_start" }
const LATE_ENDED: HostSessionEnd = { kind: "ended", via: "close_session" }

async function endOnce(context: LifecycleContext, record: TaskRecord, active: () => boolean): Promise<HostSessionEnd> {
  try {
    return await endHostSessionChild(context, record, active)
  } catch (error) {
    log("senpi-task host session end pass failed", { taskId: record.task_id, error: String(error) })
    return { kind: "not_ended", reason: "end_failed" }
  }
}

function settledFirst(settled: Promise<boolean>, waited: Promise<void>): Promise<boolean> {
  return Promise.race([settled.catch(() => false), waited.then(() => false)])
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
