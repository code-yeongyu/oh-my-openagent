import { afterEach, describe, expect, test } from "bun:test"

import type { SendOutcome } from "../../steering"
import { bounded } from "../../lifecycle/__fixtures__/live-parent-clock"
import { baseSpec, cleanupProjects, makeManager } from "../../manager/__fixtures__/manager-fakes"
import { runTaskSend } from "./send"
import type { LateSendDelivery } from "./send"
import type { SendManager, SendToolResult } from "./types"

afterEach(cleanupProjects)

function busyManager(): { manager: SendManager; settle: (outcome: SendOutcome) => void; calls: () => number } {
  const pending = Promise.withResolvers<SendOutcome>()
  let calls = 0
  return {
    manager: {
      sendToTask: () => {
        calls += 1
        return pending.promise
      },
      list: () => [],
    },
    settle: pending.resolve,
    calls: () => calls,
  }
}

type Late = { readonly result: SendToolResult; readonly delivery: LateSendDelivery }

function lateOutcomes(): {
  deliver: (result: SendToolResult, delivery: LateSendDelivery) => void
  next: Promise<Late>
} {
  const arrived = Promise.withResolvers<Late>()
  return { deliver: (result, delivery) => arrived.resolve({ result, delivery }), next: arrived.promise }
}

describe("task_send against a busy task host (#10042)", () => {
  test("#given a send the host does not answer #when task_send runs #then it returns delivering and the outcome arrives later", async () => {
    // given
    const { manager, store, inProcess } = makeManager()
    const worker = await manager.start(baseSpec({ parent_session_id: "parent-1", name: "worker" }))
    if (worker.kind !== "started") throw new Error("expected worker to start")
    store.mutate(worker.task_id, (record) => ({ ...record, nickname: "Naiad" }))
    const child = inProcess.handles.get(worker.task_id)
    if (child === undefined) throw new Error("expected active worker handle")
    const receipt = Promise.withResolvers<void>()
    child.handle.steer = () => receipt.promise
    const late = lateOutcomes()

    // when
    const result = await bounded(
      runTaskSend(manager, { to: "Naiad", message: "hi" }, "parent-1", undefined, {
        deliverLateOutcome: late.deliver,
      }),
    )
    receipt.resolve()

    // then
    expect(result.details).toMatchObject({
      kind: "delivering", to: "Naiad", task_id: worker.task_id, nickname: "Naiad", reason: "host_slow",
    })
    expect(result.content[0]).toMatchObject({ text: expect.stringContaining(`Naiad (${worker.task_id})`) })
    const arrived = await bounded(late.next)
    expect(arrived.result.details).toMatchObject({ kind: "steered", task_id: worker.task_id, nickname: "Naiad" })
    expect(arrived.delivery).toEqual({ cause: "host_slow", callerSessionId: "parent-1" })
  })

  test("#given a send still in flight #when the parent turn aborts #then task_send returns at once and the outcome still arrives", async () => {
    // given
    const busy = busyManager()
    const late = lateOutcomes()
    const controller = new AbortController()
    const running = runTaskSend(busy.manager, { to: "st_00000001", message: "hi" }, "parent-1", undefined, {
      signal: controller.signal,
      deliverLateOutcome: late.deliver,
    })

    // when
    controller.abort(new Error("parent aborted"))
    const result = await bounded(running)
    busy.settle({
      kind: "not_continuable",
      task_id: "st_00000001",
      reason: "session_unavailable",
      suggestion: "read it",
    })

    // then
    expect(result.details).toMatchObject({ kind: "delivering", reason: "aborted" })
    const arrived = await bounded(late.next)
    expect(arrived.result.details).toMatchObject({ kind: "not_continuable", reason: "session_unavailable" })
    expect(arrived.delivery.cause).toBe("aborted")
  })

  test("#given a parent turn already aborted #when task_send runs #then nothing is sent", async () => {
    const busy = busyManager()
    const controller = new AbortController()
    controller.abort(new Error("parent aborted"))

    const result = await bounded(
      runTaskSend(busy.manager, { to: "st_00000001", message: "hi" }, "parent-1", undefined, {
        signal: controller.signal,
      }),
    )

    expect(busy.calls()).toBe(0)
    expect(result.details).toMatchObject({ kind: "aborted" })
  })

  test("#given a caller with no channel for a late outcome (Desktop RPC, team member) #when its turn aborts mid-send #then task_send still returns at once", async () => {
    const busy = busyManager()
    const controller = new AbortController()
    const running = runTaskSend(busy.manager, { to: "st_00000001", message: "hi" }, "parent-1", undefined, {
      signal: controller.signal,
    })

    controller.abort(new Error("parent aborted"))
    const result = await bounded(running)
    busy.settle({ kind: "revived", task_id: "st_00000001", run_epoch: 2 })

    expect(result.details).toMatchObject({ kind: "delivering", reason: "aborted" })
    expect(busy.calls()).toBe(1)
  })
})
