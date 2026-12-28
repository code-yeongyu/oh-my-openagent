import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test"

import type { ManagerStartSpec } from "../manager/types"
import type { TaskRecord } from "../state"
import { dagNodeTransitionedEvent } from "./events"
import type { DagRunRecordV1 } from "./manager"
import { controlJournal } from "./node-control-context"
import type { DagTaskOwner, OwnedStartResult } from "./owner"
import { persistDagNodeResult } from "./results"
import { createDagRunReservations } from "./run-reservations"
import type { DagSchedulerOptions } from "./scheduler"
import type { AttachedTask, AttachedTaskSettlement } from "./scheduler-context"
import { createSettlementMailbox } from "./scheduler-settlements"
import type { DagNodeId } from "./types"
import {
  cleanupTempProjects,
  deferred,
  definition,
  drainMicrotasks,
  FrontierFakeManager,
  frontierFixture,
  node,
  runId,
  whenNodeState,
  whenNodeTransition,
} from "./scheduler-frontier.test-harness"

setDefaultTimeout(process.platform === "win32" ? 60_000 : 20_000)

afterEach(cleanupTempProjects)

// waitFor().then(...) creates the scheduler's settlement promise. Observe that instance only:
// each subsequent then on it attaches a reaction, which a still-running child cannot release.
class SubscriptionManager extends FrontierFakeManager {
  readonly subscriptions: (() => number)[] = []

  override waitFor(taskId: string): Promise<TaskRecord> {
    const completion = super.waitFor(taskId)
    const then = completion.then.bind(completion)
    spyOn(completion, "then").mockImplementation((fulfilled, rejected) => {
      const settlement = then(fulfilled, rejected)
      const reactions = spyOn(settlement, "then")
      this.subscriptions.push(() => reactions.mock.calls.length)
      return settlement
    })
    return completion
  }
}

function attachment(id: string): AttachedTask {
  const folded = deferred<void>()
  return { nodeId: id as DagNodeId, selfResumed: false, folded: folded.promise, resolveFolded: folded.resolve }
}

describe("DAG settle loops release what they waited on (#16582)", () => {
  test("cancelling a live mailbox visits none of its already answered child waits", async () => {
    const mailbox = createSettlementMailbox(() => true)
    let visits = 0
    for (const id of ["a", "b", "c"]) {
      const task = attachment(id)
      let answered = false
      const waiting = mailbox.next({
        get cancelled() {
          if (answered) visits++
          return true
        },
      })
      mailbox.attach(task, Promise.resolve({ nodeId: task.nodeId, kind: "released" }))
      await waiting
      answered = true
    }
    mailbox.cancel()
    expect(visits).toBe(0)
  })
  test.each(["frontier", "open admission batch"] as const)(
    "%s: folding children adds no reactions to a running sibling",
    async (loop) => {
      const gate = deferred<void>()
      const manager = new SubscriptionManager({ beforeStart: (id) => (id === "gate" ? gate.promise : undefined) })
      const ids = ["a", "b", "c"]
      const { scheduler } = frontierFixture(
        definition([
          ...(loop === "frontier" ? [] : [node("gate")]),
          node("slow"),
          node("a"),
          node("b", ["a"]),
          node("c", ["b"]),
        ]),
        manager,
      )
      const done = scheduler.run()
      await whenNodeState(scheduler, "slow", "running")
      for (const id of ids) {
        await whenNodeState(scheduler, id, "running")
        await drainMicrotasks()
        manager.complete(id)
        await whenNodeState(scheduler, id, "completed")
      }
      await drainMicrotasks()
      const reactions = manager.subscriptions.map((count) => count())
      gate.resolve()
      if (loop !== "frontier") {
        await manager.whenStarted("gate")
        manager.complete("gate")
      }
      manager.complete("slow")
      expect({ reactions, status: (await done).status }).toEqual({ reactions: [1, 1, 1, 1], status: "completed" })
    },
  )

  test.each(["before", "after"] as const)("retirement discards a settlement arriving %s cancel", async (arrival) => {
    const mailbox = createSettlementMailbox(() => true)
    const task = attachment("child")
    const completion = deferred<AttachedTaskSettlement>()
    mailbox.attach(task, completion.promise)
    if (arrival === "after") mailbox.cancel()
    completion.resolve({ nodeId: task.nodeId, kind: "released" })
    await completion.promise
    if (arrival === "before") mailbox.cancel()
    // next takes a queued settlement before cancellation, even when both are ready.
    expect((await mailbox.next({ cancelled: true })).kind).toBe("cancelled")
  })

  test("#given an admission batch held open by a slow start #when a foreign completion lands together with another start returning #then the completed node's dependent starts without waiting for the slow start", async () => {
    // given - "gate" holds the batch open; "quick" returns its start right after "a" completes elsewhere
    const gate = deferred<void>()
    const quickGo = deferred<void>()
    let completeForeign = (): void => undefined
    class CoalescingManager extends FrontierFakeManager {
      override async startOwned(spec: ManagerStartSpec, owner: DagTaskOwner): Promise<OwnedStartResult> {
        const nodeId = String(owner.nodeId)
        if (nodeId === "gate") await gate.promise
        if (nodeId === "quick") await quickGo.promise
        const result = await super.startOwned(spec, owner)
        if (nodeId === "quick") queueMicrotask(() => completeForeign())
        return result
      }
    }
    const manager = new CoalescingManager()
    const { scheduler, store } = frontierFixture(
      definition([node("gate"), node("quick"), node("a"), node("b", ["a"])]),
      manager,
    )
    const done = scheduler.run()
    await whenNodeState(scheduler, "a", "running")
    const durable = (): DagRunRecordV1 => {
      const record = store.readCheckpoint<DagRunRecordV1>(runId)
      if (record === null) throw new Error("missing durable checkpoint")
      return record
    }
    const child = manager.recordOf("a")
    if (child === undefined) throw new Error("missing fake child for a")
    persistDagNodeResult({
      store,
      runId,
      nodeId: "a" as DagNodeId,
      record: { ...child, status: "completed", final_response: "done a" },
      now: () => Date.parse("2026-08-25T00:00:03.000Z"),
    })
    completeForeign = () =>
      controlJournal(
        {
          reservations: createDagRunReservations(),
          store,
          taskManager: manager,
          initialRecord: durable(),
        } as DagSchedulerOptions,
        durable(),
      ).append(
        dagNodeTransitionedEvent({
          nodeId: "a" as DagNodeId,
          from: "running",
          to: "completed",
          reason: { kind: "succeeded" },
        }),
      )

    // when
    quickGo.resolve()

    // then
    await drainMicrotasks()
    const admitted = [...manager.starts]
    gate.resolve()
    for (const id of ["gate", "quick", "b"]) {
      await manager.whenStarted(id)
      manager.complete(id)
    }
    expect({
      dependentStarted: admitted.includes("b"),
      gateStarted: admitted.includes("gate"),
      status: (await done).status,
    }).toEqual({ dependentStarted: true, gateStarted: false, status: "completed" })
  })

  test("#given a parked denial and a running child #when the child settles and its residency wake fires in the same tick #then the child is folded before the freed slot is re-probed", async () => {
    // given - one resident slot: "a" holds it, "b" is denied and parked, "c" depends on "a"
    let stateAtReprobe: string | undefined
    const manager = new FrontierFakeManager({
      residencyLimit: 1,
      beforeStart: (id) => {
        if (id === "b" && manager.recordOf("a")?.status === "completed")
          stateAtReprobe = scheduler.snapshot().nodes.find((entry) => entry.id === "a")?.state
        return undefined
      },
    })
    const { scheduler, events } = frontierFixture(definition([node("a"), node("b"), node("c", ["a"])]), manager)
    const done = scheduler.run()
    await manager.whenStarted("a")
    await manager.whenDenied("b")
    await drainMicrotasks()
    const aCompleted = whenNodeTransition(scheduler, "a", (event) => event.to === "completed")
    const bRunning = whenNodeState(scheduler, "b", "running")

    // when - FrontierFakeManager.complete resolves the child and fires the session residency wake together
    manager.complete("a")
    await aCompleted
    await bRunning

    // then - "a" was folded before the residency wake re-probed the parked denial
    const order = events().flatMap((event) =>
      event.type === "dag.node.transitioned" && (event.to === "completed" || event.to === "running")
        ? [`${String(event.nodeId)}:${event.to}`]
        : [],
    )
    manager.complete("b")
    await manager.whenStarted("c")
    manager.complete("c")
    expect({ stateAtReprobe, order: order.slice(0, 3), status: (await done).status }).toEqual({
      stateAtReprobe: "completed",
      order: ["a:running", "a:completed", "b:running"],
      status: "completed",
    })
  })
})
