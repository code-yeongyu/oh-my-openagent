import { log } from "@oh-my-opencode/utils"

import { isHostSessionRecord, ownsPendingStop, type HostSessionEnd } from "../lifecycle/host-session"
import type { ManagedChildHandle } from "../manager/child-handle"
import type { TaskRecord } from "../state"
import type { SteeringPort } from "./types"

export type FirstEndResult = {
  readonly end: HostSessionEnd | { readonly kind: "ended"; readonly via: "handle" }
  readonly pendingHandle?: { readonly settled: Promise<boolean>; readonly cancel: () => Promise<void> }
}

export async function firstHostSessionEnd(
  port: SteeringPort,
  record: TaskRecord,
  current: () => boolean,
  handle?: ManagedChildHandle,
): Promise<FirstEndResult> {
  const taskId = record.task_id
  if (handle?.stopWhenReachable !== undefined && handle.hasExited?.() !== true) {
    try {
      await handle.stopWhenReachable()
      if (!isHostSessionRecord(record)) return { end: { kind: "ended", via: "handle" } }
    } catch (error) {
      log("senpi-task host session stop did not reach its child", { taskId, error: String(error) })
    }
  }
  if (handle?.hostEndAnswered?.() === true) return { end: { kind: "ended", via: "handle" } }
  const pendingHandle = handle?.pendingHostEnd?.()
  if (!current() || !ownsPendingStop(record, port.store.load(taskId))) {
    void pendingHandle?.cancel()
    return { end: { kind: "not_ended", reason: "owner_changed" } }
  }
  const cancel = port.destruction.hostSessionCancel
  if (cancel === undefined) {
    if (pendingHandle !== undefined) {
      return { end: { kind: "pending", settled: pendingHandle.settled }, pendingHandle }
    }
    return { end: { kind: "not_ended", reason: "host_unknown" } }
  }
  const freshEnd = cancel.end(record, current).catch((error: unknown): HostSessionEnd => {
    log("senpi-task host session cancel could not confirm the end", { taskId, error: String(error) })
    return { kind: "not_ended", reason: "end_failed" }
  })
  if (pendingHandle === undefined) return { end: await freshEnd }
  const handleConfirmed = new Promise<FirstEndResult>((resolve) => {
    void pendingHandle.settled.then(
      (closed) => {
        if (closed) resolve({ end: { kind: "ended", via: "handle" }, pendingHandle })
      },
      () => undefined,
    )
  })
  return await Promise.race([handleConfirmed, freshEnd.then((end): FirstEndResult => ({ end, pendingHandle }))])
}
