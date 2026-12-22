import { afterEach, describe, expect, test } from "bun:test"

import { DEFAULT_HOST_SESSION_RETRY_POLICY } from "../lifecycle"
import { runTaskCancel } from "../tools/control/cancel"
import { runTaskOutput } from "../tools/output/output"
import {
  bounded,
  concurrencyOf,
  createBackoffGate,
  hostHolds,
  recordAt,
  sessionOf,
  waitForCondition,
} from "./rpc-host/__fixtures__/cancel-lane"
import { HOST_CHILD_MODEL, startHostWorld, type HostWorld } from "./rpc-host/__fixtures__/host-world"
import { manualRecoveryClock } from "./rpc-host/__fixtures__/manual-recovery-clock"

const worlds: HostWorld[] = []

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.cleanup()
})

async function setupSilentLane(sessionId: string, childCount: number, retrySchedule: readonly number[]) {
  const world = await startHostWorld({ sessionProcesses: true, transcripts: true })
  worlds.push(world)
  const clock = manualRecoveryClock()
  const backoff = createBackoffGate()
  let nowMs = Date.parse("2026-12-22T07:00:00.000Z")
  let listFails = false
  const parent = world.connect(sessionId, {
    settings: { default_concurrency: 1, global_concurrency: 1 },
    reattachDelaysMs: [0, 0],
    recoveryClock: clock,
    now: () => nowMs,
    deferredRetryBackoffMs: retrySchedule,
    hostRetryWait: backoff.wait,
    failListSessions: () => listFails,
  })
  await parent.startChildren(childCount)
  return {
    world,
    parent,
    clock,
    backoff,
    getNow: () => nowMs,
    advanceNow: (ms: number) => {
      nowMs += ms
    },
    setListFails: (fails: boolean) => {
      listFails = fails
    },
  }
}

describe("unconfirmed host-session cancel lifecycle (#17620 Option A)", () => {
  test("#given a silent host during recovery #when cancelled and host later acknowledges before 180s #then cancel_pending is observable and late ack ends cancelled", async () => {
    // given
    const lane = await setupSilentLane("parent-late-ack", 2, [])
    const { world, parent } = lane
    const childA = recordAt(parent, 0)
    const childB = recordAt(parent, 1)
    const sessionA = sessionOf(world, childA)
    const releaseOpen = world.host.holdReply("open_session")
    const reopenAsked = world.host.waitForCommand("open_session")
    world.host.cutConnections()
    await reopenAsked

    // when
    const cancelled = await bounded(
      runTaskCancel(parent.manager, { task_id: childA.task_id, reason: "stop A" }, parent.sessionId),
      "task_cancel",
    )
    const cancellingOutput = await runTaskOutput(
      { manager: parent.manager, stateDir: parent.store.stateDir, now: lane.getNow },
      { task_id: childA.task_id },
      parent.sessionId,
    )

    // then
    expect(cancelled.details).toMatchObject({ kind: "cancel_pending", task_id: childA.task_id })
    expect(parent.store.load(childA.task_id)?.status).toBe("running")
    expect(parent.store.load(childA.task_id)?.cancel_requested?.unconfirmed_at).toBeUndefined()
    expect(cancellingOutput.details).toMatchObject({
      kind: "status",
      snapshot: { status: "running", cancel_state: "cancelling" },
    })
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
    expect(parent.store.load(childB.task_id)?.status).toBe("pending")

    // when
    const closed = world.host.waitForCommand("close_session")
    const nextPrompt = world.host.waitForCommand("prompt")
    releaseOpen()
    await bounded(closed, "late close_session")
    const settledA = await bounded(parent.manager.waitFor(childA.task_id), "cancelled record")
    await bounded(sessionA.processExit ?? Promise.resolve(), "childA exit")
    await bounded(nextPrompt, "childB prompt")
    await parent.manager.whenLaunched?.(childB.task_id)

    // then
    expect(settledA.status).toBe("cancelled")
    expect(hostHolds(world, childA)).toBe(false)
    expect(parent.store.load(childB.task_id)?.status).toBe("running")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
  })

  test("#given host silence across the 180s recovery bound #when 180s elapses #then task becomes stop_unconfirmed and releases slot at 180s while background retries keep running and late ack never double-releases", async () => {
    // given
    const retrySchedule = DEFAULT_HOST_SESSION_RETRY_POLICY.deferredRetryBackoffMs
    const lane = await setupSilentLane("parent-180s-option-a", 3, retrySchedule)
    const { world, parent, clock, backoff } = lane
    const childA = recordAt(parent, 0)
    const childB = recordAt(parent, 1)
    const childC = recordAt(parent, 2)
    const sessionA = sessionOf(world, childA)

    world.host.withholdReply("open_session")
    lane.setListFails(true)
    const reopenAsked = world.host.waitForCommand("open_session")
    world.host.cutConnections()
    await reopenAsked

    // when
    const cancelled = await runTaskCancel(
      parent.manager,
      { task_id: childA.task_id, reason: "abort A" },
      parent.sessionId,
    )
    expect(cancelled.details).toMatchObject({ kind: "cancel_pending", task_id: childA.task_id })
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
    expect(parent.store.load(childB.task_id)?.status).toBe("pending")

    lane.advanceNow(180_000)
    clock.expire()
    const firstBgRetry = await backoff.nextWait()
    await waitForCondition(
      () => parent.store.load(childA.task_id)?.cancel_requested?.unconfirmed_at !== undefined,
      "childA stop_unconfirmed right at 180s",
    )

    // then
    expect(firstBgRetry.ms).toBe(5_000)
    expect(parent.store.load(childA.task_id)?.status).toBe("running")
    expect(concurrencyOf(parent).leaseState(childA.task_id, childA.notification.run_epoch)).toBeUndefined()
    expect(concurrencyOf(parent).leaseState(childB.task_id, childB.notification.run_epoch)).toBe("held")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
    expect(parent.store.load(childC.task_id)?.status).toBe("pending")

    const unconfirmedOutput = await runTaskOutput(
      { manager: parent.manager, stateDir: parent.store.stateDir, now: lane.getNow },
      { task_id: childA.task_id },
      parent.sessionId,
    )
    expect(unconfirmedOutput.details).toMatchObject({
      kind: "status",
      snapshot: { status: "running", cancel_state: "stop_unconfirmed" },
    })
    const outText = unconfirmedOutput.content[0]?.type === "text" ? unconfirmedOutput.content[0].text : ""
    expect(outText).toContain("[stop unconfirmed - retry]")
    expect(outText).toContain("previous task may still be running on the host")

    // when
    const promptB = world.host.waitForCommand("prompt")
    const closedA = world.host.waitForCommand("close_session")
    lane.setListFails(false)
    world.host.allowReply("open_session")
    lane.advanceNow(firstBgRetry.ms)
    firstBgRetry.resolve()
    await bounded(promptB, "Task B prompt")
    await bounded(closedA, "background retry closes Task A")
    await bounded(sessionA.processExit ?? Promise.resolve(), "Task A exit")
    await waitForCondition(() => parent.store.load(childA.task_id)?.status === "cancelled", "Task A cancelled")

    // then
    expect(hostHolds(world, childA)).toBe(false)
    expect(parent.store.load(childB.task_id)?.status).toBe("running")
    expect(parent.store.load(childC.task_id)?.status).toBe("pending")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
    expect(concurrencyOf(parent).queuePosition(HOST_CHILD_MODEL, childC.task_id)).toBe(1)
  })

  test("#given all 10 background stop retries exhaust across restart #when host reconnects later #then orphan is stopped and never resumed", async () => {
    // given
    const retrySchedule = DEFAULT_HOST_SESSION_RETRY_POLICY.deferredRetryBackoffMs
    const lane = await setupSilentLane("parent-restart", 1, retrySchedule)
    const { world, parent: parent1, clock, backoff } = lane
    const childA = recordAt(parent1, 0)
    const sessionA = sessionOf(world, childA)

    world.host.withholdReply("open_session")
    lane.setListFails(true)
    const reopenAsked = world.host.waitForCommand("open_session")
    world.host.cutConnections()
    await reopenAsked

    await runTaskCancel(parent1.manager, { task_id: childA.task_id, reason: "stop before restart" }, parent1.sessionId)
    lane.advanceNow(180_000)
    clock.expire()
    for (let step = 0; step < retrySchedule.length; step += 1) {
      const retry = await backoff.nextWait()
      lane.advanceNow(retry.ms)
      retry.resolve()
    }
    await waitForCondition(
      () => parent1.store.load(childA.task_id)?.cancel_requested?.unconfirmed_at !== undefined,
      "childA stays stop_unconfirmed after 10 retries",
    )

    // when
    await parent1.lifecycle.suspendOnSessionShutdown({ parentSessionId: parent1.sessionId, reason: "restart" })
    parent1.lifecycle.dispose?.()
    const markAfterRestart = world.host.commands.length
    let listFails = true
    const parent2 = world.connect("parent-restart", {
      settings: { default_concurrency: 1, global_concurrency: 1 },
      reattachDelaysMs: [0, 0],
      recoveryClock: manualRecoveryClock(),
      now: lane.getNow,
      failListSessions: () => listFails,
    })
    await parent2.lifecycle.reconcileOnSessionStart(parent2.sessionId)

    // then
    expect(parent2.store.load(childA.task_id)?.status).toBe("running")
    expect(parent2.store.load(childA.task_id)?.cancel_requested?.unconfirmed_at).toBeDefined()
    expect(hostHolds(world, childA)).toBe(true)

    // when
    listFails = false
    world.host.allowReply("open_session")
    const outcomes = await parent2.lifecycle.notifyHostReachable?.(world.host.socketPath)
    await bounded(sessionA.processExit ?? Promise.resolve(), "orphaned childA exit")

    // then
    expect(outcomes?.some((outcome) => outcome.task_id === childA.task_id)).toBe(true)
    expect(parent2.store.load(childA.task_id)?.status).toBe("cancelled")
    expect(hostHolds(world, childA)).toBe(false)
    expect(world.host.commands.slice(markAfterRestart).map((command) => command.type)).not.toContain("prompt")
  })
})
