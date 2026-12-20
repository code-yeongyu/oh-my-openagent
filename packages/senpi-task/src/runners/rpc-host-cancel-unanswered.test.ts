import { expect, spyOn, test } from "bun:test"

import { transitionTaskRecord } from "../state"
import { createTaskRecordStore } from "../store"
import { ownedTaskState } from "../store/__fixtures__/owned-task-state"
import { runTaskCancel } from "../tools/control/cancel"
import { bounded, concurrencyOf, hostHolds, recordAt, sessionOf } from "./rpc-host/__fixtures__/cancel-lane"
import { HOST_CHILD_MODEL, startHostWorld } from "./rpc-host/__fixtures__/host-world"

for (const write of ["steering", "outcome retry"] as const) {
  test(`#given a confirmed stop #when a second writer claims the same epoch at the ${write} write #then the old proof cannot end or release the replacement (#17202)`, async () => {
    // given
    const world = await startHostWorld()
    const parent = world.connect("parent", { settings: { default_concurrency: 1 } })
    const successor = createTaskRecordStore(ownedTaskState(world.projectDir))
    await parent.startChildren(2)
    const child = recordAt(parent, 0)
    const transition = parent.store.transition.bind(parent.store)
    let attempts = 0
    spyOn(parent.store, "transition").mockImplementation((id, next) => {
      if (id === child.task_id && next.type === "cancel") {
        attempts++
        if (attempts === 1 && write === "outcome retry") {
          const current = parent.store.load(id)
          if (!current) throw new Error("missing child")
          return { ...transitionTaskRecord(current, next), applied: false, record: current }
        }
        // Between the final load and the transition's locked read. No epoch bump.
        successor.mutate(id, (record) => ({ ...record, residency_claim: "new-owner" }))
      }
      return transition(id, next)
    })

    // when
    const result = await bounded(parent.manager.cancelTask(child.task_id), "the first stop")
    await new Promise<void>((resolve) => setImmediate(resolve))

    // then
    expect(attempts).toBe(write === "steering" ? 1 : 2)
    expect(successor.load(child.task_id)).toMatchObject({ status: "running", residency_claim: "new-owner" })
    expect(concurrencyOf(parent).leaseState(child.task_id, child.notification.run_epoch)).toBe("held")
    expect(recordAt(parent, 1).status).toBe("pending")
    expect(world.commandsOfType("prompt")).toBe(1)
    if (write === "steering") {
      expect(result).toMatchObject({
        kind: "noop",
        status: "running",
        reason: expect.stringContaining("owner changed"),
      })
    } else {
      expect(result).toMatchObject({ kind: "cancel_pending", reason: "cancel_write_pending" })
    }
  })
}

for (const path of ["individual", "parent"] as const) {
  test(`#given a host that refuses abort and close #when ${path} Stop runs #then only a confirmed retry ends the child and frees its lane (#17202)`, async () => {
    // given
    const world = await startHostWorld({ sessionProcesses: true })
    const parent = world.connect("parent", { settings: { default_concurrency: 2 } })
    await parent.startChildren(2)
    const child = recordAt(parent, 0)
    const sibling = recordAt(parent, 1)
    const target = sessionOf(world, child)
    const survivor = sessionOf(world, sibling)
    if (target.processExit === undefined || survivor.processPid === undefined)
      throw new Error("missing session process")
    world.host.failReply("abort", "unresponsive")
    world.host.failReply("close_session", "unresponsive")
    const stop = async () =>
      path === "individual"
        ? (await runTaskCancel(parent.manager, { task_id: child.task_id }, parent.sessionId)).details
        : parent.manager.cancelTask(child.task_id, "parent stop", {
            abort: "skip",
            expectedRunEpoch: child.notification.run_epoch,
          })

    // when
    const first = await bounded(stop(), "unconfirmed stop")
    await new Promise<void>((resolve) => setImmediate(resolve))

    // then
    expect(first.kind).toBe("cancel_pending")
    expect(hostHolds(world, child)).toBe(true)
    expect(parent.store.load(child.task_id)?.cancel_requested).toBeDefined()
    expect(parent.store.load(child.task_id)?.status).toBe("running")
    expect(parent.store.load(child.task_id)?.residency_state).toBe("resident")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(2)

    // when the host answers again after this fixture's empty retry schedule
    world.host.failReply("abort", undefined)
    world.host.failReply("close_session", undefined)
    const second = await bounded(stop(), "confirmed stop")

    // then
    expect(second.kind).toBe("cancelled")
    await bounded(target.processExit, "the target process to exit")
    expect(parent.store.load(child.task_id)).toMatchObject({ status: "cancelled", residency_state: "disposed" })
    expect(hostHolds(world, child)).toBe(false)
    expect(sessionOf(world, sibling).processPid).toBe(survivor.processPid)
    expect(parent.store.load(sibling.task_id)?.status).toBe("running")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
  })
}
