import { afterEach, describe, expect, test } from "bun:test"

import { runTaskCancel } from "../tools/control/cancel"
import {
  bounded,
  concurrencyOf,
  cutWithReopenHeld,
  hostHolds,
  recordAt,
  sessionOf,
  startCancelLane,
} from "./rpc-host/__fixtures__/cancel-lane"
import { HOST_CHILD_MODEL, type HostWorld } from "./rpc-host/__fixtures__/host-world"

/**
 * omo#9403, seen live: a parent cancelled a child, the child's task-host shard crashed before the stop
 * reached it, and crash recovery reopened the child's session from its transcript - it ran on for
 * minutes after its record said cancelled. An accepted cancel is final: recovery that reaches the
 * host again ends the session there instead of bringing the child back.
 */

const worlds: HostWorld[] = []

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.cleanup()
})

describe("a cancel the host crash interrupts", () => {
  test("#given task_cancel accepted for a running child #when its host shard dies before the stop lands and crash recovery reattaches #then the child is not running, the record is cancelled, and its lease is free", async () => {
    // given - the cancel is accepted and its abort is in flight
    const lane = await startCancelLane(worlds, 1)
    const { world, parent } = lane
    await parent.startChildren(2)
    const child = recordAt(parent, 0)
    world.host.withholdReply("abort")
    const abortAsked = world.host.waitForCommand("abort")
    const cancelling = runTaskCancel(parent.manager, { task_id: child.task_id }, parent.sessionId)
    await bounded(abortAsked, "the cancel's abort")
    const mark = world.host.commands.length

    // when - the shard dies and comes back; recovery reopens the child's session from its transcript
    const reopened = world.host.waitForCommand("open_session")
    const closed = world.host.waitForCommand("close_session")
    const nextPrompt = world.host.waitForCommand("prompt")
    await world.host.restart()
    await bounded(reopened, "crash recovery's reopen")
    world.host.allowReply("abort")
    await bounded(closed, "the reopened session's close")
    const cancelled = await bounded(cancelling, "task_cancel")

    // then
    expect(cancelled.details).toMatchObject({ kind: "cancelled", task_id: child.task_id })
    expect(parent.store.load(child.task_id)?.status).toBe("cancelled")
    expect(String((await bounded(nextPrompt, "the next child's prompt")).payload.message)).toBe(
      "host child parent-a #1",
    )
    expect(hostHolds(world, child)).toBe(false)
    expect(world.host.commands.slice(mark).filter((command) => command.type === "prompt")).toHaveLength(1)
    expect(recordAt(parent, 1).status).toBe("running")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
  })

  test("#given task_cancel accepted while transport recovery is already in flight #when the host reopens before the stop lands #then the recovered session is closed and the child is cancelled", async () => {
    const lane = await startCancelLane(worlds, 1)
    const { world, parent } = lane
    await parent.startChildren(2)
    const child = recordAt(parent, 0)
    const session = world.host
      .sessions()
      .find((candidate) => candidate.sessionPath === child.host_session?.session_path)
    const mark = world.host.commands.length
    const reopened = world.host.waitForCommand("open_session")
    const closed = world.host.waitForCommand("close_session")
    const nextPrompt = world.host.waitForCommand("prompt")
    world.host.cutConnections()
    const cancelling = runTaskCancel(parent.manager, { task_id: child.task_id }, parent.sessionId)
    await bounded(reopened, "crash recovery's reopen")
    const cancelled = await bounded(cancelling, "task_cancel")
    await bounded(closed, "the reopened session's close")
    await bounded(session?.processExit ?? Promise.resolve(), "the cancelled child's process exit")
    expect(cancelled.details).toMatchObject({ kind: "cancelled", task_id: child.task_id })
    expect(parent.store.load(child.task_id)?.status).toBe("cancelled")
    expect(String((await bounded(nextPrompt, "the next child's prompt")).payload.message)).toBe(
      "host child parent-a #1",
    )
    expect(hostHolds(world, child)).toBe(false)
    expect(
      world.host.commands
        .slice(mark)
        .filter(
          (command) =>
            command.type === "open_session" && command.payload.sessionPath === child.host_session?.session_path,
        ),
    ).toHaveLength(1)
    expect(world.host.commands.slice(mark).filter((command) => command.type === "prompt")).toHaveLength(1)
    expect(recordAt(parent, 1).status).toBe("running")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
  })

  test("#given task_cancel accepted while transport recovery open_session is held #when the reopen reply arrives later #then the child is not marked cancelled while the host still holds it and the host hold is released once cancel settles", async () => {
    // given - transport recovery is already in flight and its open_session reply is still pending
    const lane = await startCancelLane(worlds, 1)
    const { world, parent } = lane
    await parent.startChildren(2)
    const child = recordAt(parent, 0)
    const session = sessionOf(world, child)
    const mark = world.host.commands.length
    const releaseOpen = await cutWithReopenHeld(world)

    // when - cancel lands while open_session is held, and the host answers open_session afterwards
    let heldAtCancelSettlement: boolean | undefined
    const settled = parent.manager.waitFor(child.task_id).then((record) => {
      heldAtCancelSettlement = hostHolds(world, child)
      return record
    })
    const closed = world.host.waitForCommand("close_session")
    const nextPrompt = world.host.waitForCommand("prompt")
    const cancelled = await bounded(
      runTaskCancel(parent.manager, { task_id: child.task_id }, parent.sessionId),
      "task_cancel",
    )
    releaseOpen()
    const stopped = await bounded(settled, "the cancelled record")
    await bounded(closed, "the recovered session's close")
    await bounded(session.processExit ?? Promise.resolve(), "the cancelled child's process exit")

    // then - host hold was already released before cancel settled, with a single reopen on the host
    expect(cancelled.details).toMatchObject({ kind: "cancel_pending", task_id: child.task_id })
    expect(stopped.status).toBe("cancelled")
    expect(heldAtCancelSettlement).toBe(false)
    expect(hostHolds(world, child)).toBe(false)
    expect(
      world.host.commands
        .slice(mark)
        .filter(
          (command) =>
            command.type === "open_session" && command.payload.sessionPath === child.host_session?.session_path,
        ),
    ).toHaveLength(1)
    expect(String((await bounded(nextPrompt, "the next child's prompt")).payload.message)).toBe(
      "host child parent-a #1",
    )
    expect(recordAt(parent, 1).status).toBe("running")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
  })
})
