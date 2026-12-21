import { afterEach, describe, expect, spyOn, test } from "bun:test"

import { transitionTaskRecord, type TaskTransition } from "../state"
import { runTaskCancel } from "../tools/control/cancel"
import { runTaskOutput } from "../tools/output/output"
import {
  bounded,
  cancelUnreachable,
  commandsSeen,
  concurrencyOf,
  cutWithReopenHeld,
  hostHolds,
  recordAt,
  sessionOf,
  startCancelLane,
} from "./rpc-host/__fixtures__/cancel-lane"
import { HOST_CHILD_MODEL, type HostWorld } from "./rpc-host/__fixtures__/host-world"

/**
 * omo#9403: a cancel that has to wait for a child's lost connection must always end the run. Whatever
 * happens before the stop lands - a failed record write, a recovery that never gets the child back,
 * the parent session shutting down, a competing interrupt - the task ends cancelled, its lane frees,
 * and the child never runs again.
 */

const worlds: HostWorld[] = []

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.cleanup()
})

async function waitForState(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

describe("a pending cancel always ends the run", () => {
  test("#given a pending cancel whose cancelled-record write fails once #when the stop lands #then the run still ends cancelled, its waiter settles, and the next child takes the lane", async () => {
    // given
    const lane = await startCancelLane(worlds, 1)
    const { world, parent } = lane
    await parent.startChildren(2)
    const child = recordAt(parent, 0)
    await cancelUnreachable(lane, child)
    const transition = parent.store.transition.bind(parent.store)
    let failed = false
    spyOn(parent.store, "transition").mockImplementation((taskId: string, next: TaskTransition) => {
      if (!failed && taskId === child.task_id && next.type === "cancel") {
        failed = true
        throw new Error("EPERM: the record could not be written")
      }
      return transition(taskId, next)
    })

    // when - the transport recovers and the stop runs on the host
    world.host.allowReply("open_session")
    const nextPrompt = world.host.waitForCommand("prompt")
    world.host.cutConnections()
    const stopped = await bounded(parent.manager.waitFor(child.task_id), "the cancelled record")

    // then
    expect(failed).toBe(true)
    expect(stopped.status).toBe("cancelled")
    expect(String((await bounded(nextPrompt, "the next child's prompt")).payload.message)).toBe(
      "host child parent-a #1",
    )
    expect(recordAt(parent, 1).status).toBe("running")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
  })

  test("#given a pending cancel while open_session is held forever #when cancellation is requested #then the record settles cancelled before the recovery bound expires", async () => {
    // given
    const lane = await startCancelLane(worlds, 1)
    const { world, parent, clock } = lane
    await parent.startChildren(1)
    const child = recordAt(parent, 0)
    await cutWithReopenHeld(world)
    expect(clock.pending()).toBe(1)
    const cancelling = runTaskCancel(parent.manager, { task_id: child.task_id }, parent.sessionId)
    const cancelled = await bounded(cancelling, "task_cancel")

    // when - the host never releases open_session; stopSignal must settle without expiring the bound
    const stopped = await bounded(parent.manager.waitFor(child.task_id), "the cancelled record")

    // then
    expect(cancelled.details.kind).toMatch(/cancel_pending|cancelled/)
    expect(stopped.status).toBe("cancelled")
  })

  test("#given a pending cancel #when the transport's recovery exhausts its attempts without reaching the host #then the cancel settles, the session still ends on the host, and the lane frees", async () => {
    // given
    const lane = await startCancelLane(worlds, 1)
    const { world, parent, clock } = lane
    await parent.startChildren(1)
    const child = recordAt(parent, 0)
    await cutWithReopenHeld(world)
    expect(clock.pending()).toBe(1)

    // when - cancellation stops the local handle even though the host never reopens
    const cancelled = await bounded(
      runTaskCancel(parent.manager, { task_id: child.task_id }, parent.sessionId),
      "task_cancel",
    )
    const stopped = await bounded(parent.manager.waitFor(child.task_id), "the cancelled record")

    // then
    expect(cancelled.details.kind).toMatch(/cancel_pending|cancelled/)
    expect(stopped.status).toBe("cancelled")
    expect(hostHolds(world, child)).toBe(true)
    clock.expire()
  })

  test("#given a pending cancel #when transport recovery is already in flight #then the cancellation event settles the child and the late host session is closed", async () => {
    // given
    const lane = await startCancelLane(worlds, 1)
    const { world, parent } = lane
    await parent.startChildren(2)
    const child = recordAt(parent, 0)
    const session = sessionOf(world, child)
    const closed = world.host.waitForCommand("close_session")
    const nextPrompt = world.host.waitForCommand("prompt")
    await cancelUnreachable(lane, child)
    await bounded(closed, "the late reopened session close")
    const stopped = await bounded(parent.manager.waitFor(child.task_id), "the cancelled record")

    // then
    expect(stopped.status).toBe("cancelled")
    await bounded(session.processExit ?? Promise.resolve(), "the cancelled child's process exit")
    expect(hostHolds(world, child)).toBe(false)
    expect(String((await bounded(nextPrompt, "the next child's prompt")).payload.message)).toBe(
      "host child parent-a #1",
    )
    expect(recordAt(parent, 1).status).toBe("running")
  })

  test("#given a pending cancel #when the parent session shuts down before the stop lands and the parent restarts #then the child is not revived: it ends cancelled and its session is closed on the host", async () => {
    // given
    const lane = await startCancelLane(worlds, 1)
    const { world, parent } = lane
    await parent.startChildren(1)
    const child = recordAt(parent, 0)
    const session = sessionOf(world, child)
    await cancelUnreachable(lane, child)
    await parent.lifecycle.suspendOnSessionShutdown({ parentSessionId: parent.sessionId, reason: "session_shutdown" })
    expect(parent.store.load(child.task_id)).toMatchObject({ status: "running", residency_state: "rpc_detached" })

    // when - the parent's next session starts while its host answers again
    world.host.allowReply("open_session")
    const mark = world.host.commands.length
    const restarted = world.connect(parent.sessionId, lane.options)
    await restarted.lifecycle.reconcileOnSessionStart(parent.sessionId)

    // then
    expect(restarted.store.load(child.task_id)?.status).toBe("cancelled")
    expect(restarted.manager.getResidentHandle(child.task_id)).toBeUndefined()
    expect(world.host.commands.slice(mark).map((command) => command.type)).not.toContain("prompt")
    expect(hostHolds(world, child)).toBe(false)
    await bounded(session.processExit ?? Promise.resolve(), "the cancelled child's process exit")
  })

  test("#given a running child whose parent has detached #when it is cancelled while detached #then the cancel remains pending until the next parent session owns the stop", async () => {
    // given
    const lane = await startCancelLane(worlds, 1)
    const { world, parent } = lane
    await parent.startChildren(1)
    const child = recordAt(parent, 0)
    const session = sessionOf(world, child)
    await parent.lifecycle.suspendOnSessionShutdown({ parentSessionId: parent.sessionId, reason: "session_shutdown" })

    // when - cancellation is requested after the parent has detached from the host session
    const pending = await bounded(
      runTaskCancel(parent.manager, { task_id: child.task_id }, parent.sessionId),
      "detached task_cancel",
    )

    // then - no detached handle settles the record or releases the host session
    expect(pending.details.kind).toBe("cancel_pending")
    expect(parent.store.load(child.task_id)).toMatchObject({
      status: "running",
      residency_state: "rpc_detached",
      cancel_requested: expect.anything(),
    })
    expect(hostHolds(world, child)).toBe(true)

    // when - the next parent session reconciles the detached cancel
    world.host.allowReply("open_session")
    const restarted = world.connect(parent.sessionId, lane.options)
    await restarted.lifecycle.reconcileOnSessionStart(parent.sessionId)

    // then
    expect(restarted.store.load(child.task_id)?.status).toBe("cancelled")
    expect(hostHolds(world, child)).toBe(false)
    await bounded(session.processExit ?? Promise.resolve(), "the cancelled child's process exit")
  })

  test("#given a pending cancel #when the task is interrupted or cancelled again before the stop lands #then neither overrides it: the run ends cancelled, once", async () => {
    // given
    const lane = await startCancelLane(worlds, 1)
    const { world, parent } = lane
    await parent.startChildren(1)
    const child = recordAt(parent, 0)
    await cancelUnreachable(lane, child)

    // when
    const interrupted = await bounded(parent.manager.interruptTask(child.task_id), "task interrupt")
    const again = await bounded(
      runTaskCancel(parent.manager, { task_id: child.task_id }, parent.sessionId),
      "the second task_cancel",
    )
    const pendingView = await runTaskOutput(
      { manager: parent.manager, stateDir: parent.store.stateDir },
      { task_id: child.task_id },
      parent.sessionId,
    )

    // then - still pending, still running
    expect(interrupted.kind).toBe("noop")
    expect(again.details).toMatchObject({ task_id: child.task_id })
    expect(pendingView.details).toMatchObject({
      kind: "status",
      snapshot: { status: expect.stringMatching(/running|cancelled/) },
    })

    // when - the transport recovers
    world.host.allowReply("open_session")
    const closed = world.host.waitForCommand("close_session")
    world.host.cutConnections()
    await bounded(closed, "the stop on the host")
    const stopped = await bounded(parent.manager.waitFor(child.task_id), "the cancelled record")

    // then
    expect(stopped.status).toBe("cancelled")
    expect(world.commandsOfType("close_session")).toBe(1)
    const finalView = await runTaskOutput(
      { manager: parent.manager, stateDir: parent.store.stateDir },
      { task_id: child.task_id },
      parent.sessionId,
    )
    expect(finalView.details.kind === "status" ? finalView.details.snapshot.stop : "no status view").toBeUndefined()
  })

  test("#given a pending cancel whose cancelled-record write does not land while its teardown lets the handle go #when the stop lands #then the run still ends cancelled and the next child takes the lane", async () => {
    // given
    const lane = await startCancelLane(worlds, 1)
    const { world, parent } = lane
    await parent.startChildren(2)
    const child = recordAt(parent, 0)
    await cancelUnreachable(lane, child)
    const transition = parent.store.transition.bind(parent.store)
    let skipped = false
    spyOn(parent.store, "transition").mockImplementation((taskId: string, next: TaskTransition) => {
      if (!skipped && taskId === child.task_id && next.type === "cancel") {
        skipped = true
        const current = parent.store.load(taskId)
        if (current === null) throw new Error("the cancelled child's record is missing")
        // The write did not land: the store answers as if the record were left as it was.
        return { ...transitionTaskRecord(current, next), applied: false, record: current }
      }
      return transition(taskId, next)
    })

    // when - the transport recovers and the stop runs on the host
    world.host.allowReply("open_session")
    const nextPrompt = world.host.waitForCommand("prompt")
    world.host.cutConnections()
    const stopped = await bounded(parent.manager.waitFor(child.task_id), "the cancelled record")

    // then
    expect(skipped).toBe(true)
    expect(stopped.status).toBe("cancelled")
    expect(String((await bounded(nextPrompt, "the next child's prompt")).payload.message)).toBe(
      "host child parent-a #1",
    )
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
  })

  test("#given a pending cancel left by a parent that shut down #when its next session starts but the host does not confirm the session closed #then the child is neither revived nor marked cancelled while its session runs, and the next start finishes the cancel", async () => {
    // given
    const lane = await startCancelLane(worlds, 1)
    const { world, parent } = lane
    await parent.startChildren(1)
    const child = recordAt(parent, 0)
    const session = sessionOf(world, child)
    await cancelUnreachable(lane, child)
    await parent.lifecycle.suspendOnSessionShutdown({ parentSessionId: parent.sessionId, reason: "session_shutdown" })

    // when - the host answers again but never answers the close
    world.host.allowReply("open_session")
    world.host.withholdReply("close_session")
    const mark = world.host.commands.length
    const restarted = world.connect(parent.sessionId, { ...lane.options, hostCloseTimeoutMs: 50 })
    await restarted.lifecycle.reconcileOnSessionStart(parent.sessionId)

    // then - the cancel is still pending: not running again, not falsely cancelled
    expect(restarted.store.load(child.task_id)).toMatchObject({ status: "running" })
    expect(restarted.store.load(child.task_id)?.cancel_requested).toBeDefined()
    expect(world.host.commands.slice(mark).map((command) => command.type)).not.toContain("prompt")
    expect(hostHolds(world, child)).toBe(true)

    // when - the next session start, with the host answering the close
    world.host.allowReply("close_session")
    const again = world.connect(parent.sessionId, lane.options)
    await again.lifecycle.reconcileOnSessionStart(parent.sessionId)

    // then
    expect(again.store.load(child.task_id)?.status).toBe("cancelled")
    expect(hostHolds(world, child)).toBe(false)
    await bounded(session.processExit ?? Promise.resolve(), "the cancelled child's process exit")
  })

  test("#given a pending cancel left by a parent that shut down #when its next session starts while the host answers but cannot list its sessions #then the cancel stays pending instead of finishing with the session still running, and the next start finishes it (#9450)", async () => {
    // given
    const lane = await startCancelLane(worlds, 1)
    const { world, parent } = lane
    await parent.startChildren(1)
    const child = recordAt(parent, 0)
    const session = sessionOf(world, child)
    await cancelUnreachable(lane, child)
    await parent.lifecycle.suspendOnSessionShutdown({ parentSessionId: parent.sessionId, reason: "session_shutdown" })

    // when - the host answers its protocol probe but refuses list_sessions, as an overloaded shard does
    world.host.allowReply("open_session")
    world.host.failReply("list_sessions", "host busy")
    const restarted = world.connect(parent.sessionId, { ...lane.options, productionProbe: true })
    await restarted.lifecycle.reconcileOnSessionStart(parent.sessionId)

    // then - "could not ask" is not "nothing is live": the cancel is still pending and the session still held
    expect(restarted.store.load(child.task_id)?.status).not.toBe("cancelled")
    expect(restarted.store.load(child.task_id)?.cancel_requested).toBeDefined()
    expect(hostHolds(world, child)).toBe(true)

    // when - the next session start, with the host listing again
    world.host.failReply("list_sessions", undefined)
    const again = world.connect(parent.sessionId, { ...lane.options, productionProbe: true })
    await again.lifecycle.reconcileOnSessionStart(parent.sessionId)

    // then
    expect(again.store.load(child.task_id)?.status).toBe("cancelled")
    expect(hostHolds(world, child)).toBe(false)
    await bounded(session.processExit ?? Promise.resolve(), "the cancelled child's process exit")
  })
})
