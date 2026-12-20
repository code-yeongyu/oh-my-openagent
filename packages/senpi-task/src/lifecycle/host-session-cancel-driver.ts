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
  try {
    // The caller just ran a pass: start by waiting, joining only a close it left in flight.
    let end = (await inFlightHostSessionEnd(context, record)?.catch(() => NOT_STARTED)) ?? NOT_STARTED
    for (const backoffMs of context.hostRetry.deferredRetryBackoffMs) {
      if (!stillOurs()) return
      if (end.kind === "ended") return await sink.ended()
      const wait = context.hostRetry.wait(backoffMs)
      if (end.kind === "pending" && (await settledFirst(end.settled, wait))) {
        if (stillOurs()) await sink.ended()
        return
      }
      await wait
      if (!stillOurs()) return
      end = await endOnce(context, record, sink.active)
    }
    if (!stillOurs()) return
    if (end.kind === "ended") return await sink.ended()
    if (end.kind === "pending") finishOnLateClose(record, end.settled, sink, stillOurs)
  } finally {
    if (!retriesDisposed(context)) sink.settle()
  }
}

const NOT_STARTED: HostSessionEnd = { kind: "not_ended", reason: "driver_start" }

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
