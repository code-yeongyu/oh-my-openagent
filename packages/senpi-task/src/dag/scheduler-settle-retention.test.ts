// #16582: the settle loops must not leave a reaction per wake on a promise that outlives the wake. Each
// case does the loop's work many times while the long-lived owner (the run, a running sibling, a pending
// revival) stays alive, forces a collection, then asserts the folded settlements are collectable or the
// promise count is back where it started.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { heapStats } from "bun:jsc"

import type { PendingRevivals } from "../lifecycle/revival-pending"
import type { ManagerStartSpec } from "../manager/types"
import type { TaskRecord } from "../state"
import { dagNodeTransitionedEvent } from "./events"
import type { DagRunRecordV1 } from "./manager"
import { controlJournal } from "./node-control-context"
import type { DagTaskOwner, OwnedStartResult } from "./owner"
import { persistDagNodeResult } from "./results"
import { createDagRunReservations } from "./run-reservations"
import { createDagScheduler, type DagSchedulerOptions } from "./scheduler"
import type { DagNodeId } from "./types"
import {
  cleanupTempProjects,
  deferred,
  definition,
  FrontierFakeManager,
  frontierFixture,
  node,
  runId,
  timeout,
  whenNodeState,
  whenNodeTransition,
  type FakeOptions,
} from "./scheduler-frontier.test-harness"

setDefaultTimeout(process.platform === "win32" ? 60_000 : 20_000)

afterEach(cleanupTempProjects)

const ROUNDS = 40

// Hands the scheduler a fresh copy of each settled record, held by nothing but the scheduler, so a weak
// reference to it shows whether the scheduler still reaches the settlement after folding it.
class TrackedSettlements extends FrontierFakeManager {
  readonly settledCopies: WeakRef<TaskRecord>[] = []

  constructor(options: FakeOptions = {}) {
    super(options)
  }

  override waitFor(taskId: string): Promise<TaskRecord> {
    return super.waitFor(taskId).then((record) => {
      const copy = { ...record, final_response: "x".repeat(64 * 1024) }
      this.settledCopies.push(new WeakRef(copy))
      return copy
    })
  }

  reachableSettlements(): number {
    return this.settledCopies.filter((ref) => ref.deref() !== undefined).length
  }
}

async function collect(): Promise<void> {
  for (let pass = 0; pass < 8; pass += 1) {
    Bun.gc(true)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function completeAll(manager: FrontierFakeManager, ids: readonly string[]): Promise<void> {
  for (const id of ids) manager.complete(id)
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function promiseCount(): number {
  Bun.gc(true)
  return heapStats().objectTypeCounts["Promise"] ?? 0
}

describe("DAG settle loops release what they waited on (#16582)", () => {
  test("#given a run that stays alive #when its settle loop folds one child after another #then every folded settlement is collectable", async () => {
    // given - a chain, so each fold happens in the frontier's settle loop while the run keeps going
    const ids = Array.from({ length: ROUNDS + 1 }, (_, index) => `n${index}`)
    const manager = new TrackedSettlements()
    const { scheduler } = frontierFixture(
      definition(ids.map((id, index) => node(id, index === 0 ? [] : [ids[index - 1] as string]))),
      manager,
    )
    const done = scheduler.run()

    // when - every node but the last completes and is folded
    for (const id of ids.slice(0, -1)) {
      await manager.whenStarted(id)
      const folded = whenNodeState(scheduler, id, "completed")
      manager.complete(id)
      await folded
    }
    await manager.whenStarted(ids[ROUNDS] as string)
    await collect()

    // then - the run is still alive, and nothing it folded is still reachable through it
    expect(manager.reachableSettlements()).toBe(0)
    manager.complete(ids[ROUNDS] as string)
    expect((await done).status).toBe("completed")
  })

  test("#given a sibling child that keeps running #when the settle loop folds the other children one by one #then the running sibling holds none of them", async () => {
    // given
    const ids = Array.from({ length: ROUNDS }, (_, index) => `n${index}`)
    const manager = new TrackedSettlements()
    const { scheduler } = frontierFixture(
      definition([node("slow"), ...ids.map((id, index) => node(id, index === 0 ? [] : [ids[index - 1] as string]))]),
      manager,
    )
    const done = scheduler.run()
    await manager.whenStarted("slow")

    // when
    for (const id of ids) {
      await manager.whenStarted(id)
      const folded = whenNodeState(scheduler, id, "completed")
      manager.complete(id)
      await folded
    }
    await collect()

    // then
    expect(manager.reachableSettlements()).toBe(0)
    manager.complete("slow")
    expect((await done).status).toBe("completed")
  })

  test("#given an admission batch held open by a slow start #when children fold inside that batch #then neither the open start nor a running sibling holds them", async () => {
    // given - "gate" never returns from its start until the end, so every fold happens in the batch loop
    const gate = deferred<void>()
    const ids = Array.from({ length: ROUNDS }, (_, index) => `n${index}`)
    const manager = new TrackedSettlements({
      beforeStart: (nodeId) => (nodeId === "gate" ? gate.promise : undefined),
    })
    const { scheduler } = frontierFixture(
      definition([
        node("gate"),
        node("slow"),
        ...ids.map((id, index) => node(id, index === 0 ? [] : [ids[index - 1] as string])),
      ]),
      manager,
    )
    const done = scheduler.run()
    await manager.whenStarted("slow")

    // when
    for (const id of ids) {
      await manager.whenStarted(id)
      const folded = whenNodeState(scheduler, id, "completed")
      manager.complete(id)
      await folded
    }
    await collect()

    // then
    expect(manager.starts).not.toContain("gate")
    expect(manager.reachableSettlements()).toBe(0)
    gate.resolve()
    await manager.whenStarted("gate")
    manager.complete("gate")
    manager.complete("slow")
    expect((await done).status).toBe("completed")
  })

  test("#given a node waiting on a pending revival #when the lifecycle passes many times without reviving it #then the waiter leaves nothing behind per pass", async () => {
    // given - a node whose child this host still owes a revival: each lifecycle pass wakes its waiter once
    const manager = new FrontierFakeManager()
    const { scheduler: seeded, store } = frontierFixture(definition([node("waiting")]), manager)
    const record = seeded.snapshot()
    const initialRecord = {
      ...record,
      status: "running" as const,
      nodes: record.nodes.map((entry) => ({ ...entry, state: "running" as const, taskId: "task-revive" })),
    }
    const child = { ...({} as TaskRecord), task_id: "task-revive", status: "running" as const }
    manager.get = (taskId: string) => (taskId === "task-revive" ? child : undefined)
    let pass = deferred<undefined>()
    let asked = deferred<void>()
    const revivals: PendingRevivals = {
      obligation: () => {
        asked.resolve()
        return "owed"
      },
      changed: () => pass.promise,
    }
    const passOnce = async (): Promise<void> => {
      const current = pass
      asked = deferred<void>()
      pass = deferred<undefined>()
      current.resolve(undefined)
      await asked.promise
    }
    const scheduler = createDagScheduler({
      reservations: createDagRunReservations(),
      store,
      taskManager: manager,
      initialRecord,
      awaitingRevival: { tasks: new Map([["waiting" as DagNodeId, "task-revive"]]), revivals },
    })
    await asked.promise
    for (let round = 0; round < 50; round += 1) await passOnce()
    const before = promiseCount()

    // when
    for (let round = 0; round < 2000; round += 1) await passOnce()

    // then - every pass above was answered by the same live waiter, and none of them left anything behind
    expect(promiseCount() - before).toBeLessThan(200)
    await scheduler.suspend()
  })

  test("#given a suspended scheduler and a sibling that keeps running #when its other children settle after the suspension #then none of their settlements is kept", async () => {
    // given
    const ids = Array.from({ length: ROUNDS }, (_, index) => `n${index}`)
    const manager = new TrackedSettlements()
    const { scheduler } = frontierFixture(definition([node("slow"), ...ids.map((id) => node(id))]), manager)
    void scheduler.run()
    for (const id of ["slow", ...ids]) await whenNodeState(scheduler, id, "running")

    // when
    await scheduler.suspend()
    await completeAll(manager, ids)
    await collect()

    // then
    expect(manager.settledCopies).toHaveLength(ROUNDS)
    expect(manager.reachableSettlements()).toBe(0)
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
    await Promise.race([manager.whenStarted("b"), timeout("b to start while gate's start is still held")])
    expect(manager.starts).not.toContain("gate")
    gate.resolve()
    for (const id of ["gate", "quick", "b"]) {
      await manager.whenStarted(id)
      manager.complete(id)
    }
    expect((await done).status).toBe("completed")
  })

  test("#given a parked denial and a running child #when the child settles and its residency wake fires in the same tick #then the child is folded before the freed slot is re-probed", async () => {
    // given - one resident slot: "a" holds it, "b" is denied and parked, "c" depends on "a"
    const manager = new FrontierFakeManager({ residencyLimit: 1 })
    const { scheduler, events } = frontierFixture(definition([node("a"), node("b"), node("c", ["a"])]), manager)
    const done = scheduler.run()
    await manager.whenStarted("a")
    await manager.whenDenied("b")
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
    expect(order.slice(0, 3)).toEqual(["a:running", "a:completed", "b:running"])
    manager.complete("b")
    await manager.whenStarted("c")
    manager.complete("c")
    expect((await done).status).toBe("completed")
  })
})
