import { afterEach, describe, expect, test } from "bun:test"

import { DEFAULT_HOST_SESSION_RETRY_POLICY } from "../lifecycle"
import { runTaskCancel } from "../tools/control/cancel"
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

async function setupAliveRefusalLane(sessionId: string, childCount: number) {
  const world = await startHostWorld({ sessionProcesses: true, transcripts: true })
  worlds.push(world)
  const backoff = createBackoffGate()
  let nowMs = Date.parse("2026-12-22T07:00:00.000Z")
  const parent = world.connect(sessionId, {
    settings: { default_concurrency: 1, global_concurrency: 1 },
    reattachDelaysMs: [0, 0],
    recoveryClock: manualRecoveryClock(),
    now: () => nowMs,
    deferredRetryBackoffMs: DEFAULT_HOST_SESSION_RETRY_POLICY.deferredRetryBackoffMs,
    hostRetryWait: backoff.wait,
  })
  await parent.startChildren(childCount)
  return {
    world,
    parent,
    backoff,
    getNow: () => nowMs,
    advanceNow: (ms: number) => {
      nowMs += ms
    },
  }
}

async function advanceAliveRefusalTo180s(
  lane: Awaited<ReturnType<typeof setupAliveRefusalLane>>,
  taskId: string,
  queuedTaskId: string,
): Promise<{ readonly ms: number; readonly resolve: () => void }> {
  for (const expectedMs of [5_000, 15_000, 30_000, 60_000]) {
    const step = await lane.backoff.nextWait()
    expect(step.ms).toBe(expectedMs)
    expect(lane.parent.store.load(taskId)?.cancel_requested?.unconfirmed_at).toBeUndefined()
    expect(lane.parent.store.load(queuedTaskId)?.status).toBe("pending")
    lane.advanceNow(step.ms)
    step.resolve()
  }
  const toBound = await lane.backoff.nextWait()
  expect(toBound.ms).toBe(70_000)
  lane.advanceNow(toBound.ms)
  toBound.resolve()
  const restOfStep = await lane.backoff.nextWait()
  expect(restOfStep.ms).toBe(50_000)
  await waitForCondition(
    () => lane.parent.store.load(taskId)?.cancel_requested?.unconfirmed_at !== undefined,
    "task marked stop_unconfirmed at exact 180s bound",
  )
  return restOfStep
}

describe("alive-transport host stop refusal and coalesced retry (#17620 Option A)", () => {
  test("#given an alive transport whose host refuses close_session #when 180s elapses from cancel request #then task becomes stop_unconfirmed at 180s, B starts, and background retry still cleans up without double release", async () => {
    // given
    const lane = await setupAliveRefusalLane("parent-alive-refusal", 3)
    const { world, parent } = lane
    const childA = recordAt(parent, 0)
    const childB = recordAt(parent, 1)
    const childC = recordAt(parent, 2)
    const sessionA = sessionOf(world, childA)
    world.host.failReply("close_session", "host refuses stop")

    // when
    const first = await runTaskCancel(
      parent.manager,
      { task_id: childA.task_id, reason: "stop alive A" },
      parent.sessionId,
    )
    expect(first.details).toMatchObject({ kind: "cancel_pending", task_id: childA.task_id })
    const promptB = world.host.waitForCommand("prompt")
    const restOfStep = await advanceAliveRefusalTo180s(lane, childA.task_id, childB.task_id)
    await bounded(promptB, "Task B starts at 180s")
    await parent.manager.whenLaunched?.(childB.task_id)

    // then
    expect(lane.getNow() - Date.parse("2026-12-22T07:00:00.000Z")).toBe(180_000)
    expect(parent.store.load(childA.task_id)?.status).toBe("running")
    expect(concurrencyOf(parent).leaseState(childA.task_id, childA.notification.run_epoch)).toBeUndefined()
    expect(parent.store.load(childB.task_id)?.status).toBe("running")
    expect(parent.store.load(childC.task_id)?.status).toBe("pending")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)

    // when
    world.host.failReply("close_session", undefined)
    lane.advanceNow(restOfStep.ms)
    restOfStep.resolve()
    await bounded(sessionA.processExit ?? Promise.resolve(), "Task A automatic background close")
    await waitForCondition(() => parent.store.load(childA.task_id)?.status === "cancelled", "Task A cancelled")

    // then
    expect(hostHolds(world, childA)).toBe(false)
    expect(parent.store.load(childB.task_id)?.status).toBe("running")
    expect(parent.store.load(childC.task_id)?.status).toBe("pending")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
  })

  test("#given stop_unconfirmed with a background retry sleeping in backoff #when user retries task_cancel #then it skips backoff, sends one coalesced stop request, never reclaims a slot, and B keeps running", async () => {
    // given
    const lane = await setupAliveRefusalLane("parent-coalesced-retry", 3)
    const { world, parent } = lane
    const childA = recordAt(parent, 0)
    const childB = recordAt(parent, 1)
    const childC = recordAt(parent, 2)
    const sessionA = sessionOf(world, childA)
    world.host.failReply("close_session", "host refuses stop")

    await runTaskCancel(parent.manager, { task_id: childA.task_id, reason: "stop alive A" }, parent.sessionId)
    const promptB = world.host.waitForCommand("prompt")
    const sleepingStep = await advanceAliveRefusalTo180s(lane, childA.task_id, childB.task_id)
    await bounded(promptB, "Task B running after 180s")

    // when
    const closeCountBefore = world.commandsOfType("close_session")
    world.host.failReply("close_session", undefined)
    const [retry1, retry2] = await Promise.all([
      runTaskCancel(parent.manager, { task_id: childA.task_id, reason: "user retry 1" }, parent.sessionId),
      runTaskCancel(parent.manager, { task_id: childA.task_id, reason: "user retry 2" }, parent.sessionId),
    ])
    await bounded(sessionA.processExit ?? Promise.resolve(), "Task A exited on immediate retry")
    sleepingStep.resolve()

    // then
    expect(world.commandsOfType("close_session") - closeCountBefore).toBe(1)
    expect(retry1.details).toMatchObject({ kind: "cancelled", task_id: childA.task_id, status: "cancelled" })
    expect(retry2.details.kind === "cancelled" || retry2.details.kind === "noop").toBe(true)
    expect(parent.store.load(childA.task_id)?.status).toBe("cancelled")
    expect(parent.store.load(childA.task_id)?.error_message).toBe("stop alive A")
    expect(hostHolds(world, childA)).toBe(false)
    expect(parent.store.load(childB.task_id)?.status).toBe("running")
    expect(parent.store.load(childC.task_id)?.status).toBe("pending")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
  })

  test("#given first stop attempt hangs beyond 180s #when independent 180s deadline fires #then stop_unconfirmed and slot release occur before firstEnd returns", async () => {
    // given
    const world = await startHostWorld({ sessionProcesses: true, transcripts: true })
    worlds.push(world)
    const cancelBoundClock = manualRecoveryClock()
    let nowMs = Date.parse("2026-12-22T07:00:00.000Z")
    const listGate = Promise.withResolvers<void>()
    let holdList = false
    const parent = world.connect("parent-hung-first-end", {
      settings: { default_concurrency: 1, global_concurrency: 1 },
      reattachDelaysMs: [0, 0],
      recoveryClock: manualRecoveryClock(),
      cancelBoundClock,
      now: () => nowMs,
      deferredRetryBackoffMs: DEFAULT_HOST_SESSION_RETRY_POLICY.deferredRetryBackoffMs,
      holdListSessions: () => (holdList ? listGate.promise : undefined),
    })
    await parent.startChildren(3)
    const childA = recordAt(parent, 0)
    const childB = recordAt(parent, 1)
    const childC = recordAt(parent, 2)
    const sessionA = sessionOf(world, childA)
    world.host.failReply("close_session", "initial refuse so firstEnd queries list_sessions")
    holdList = true

    // when
    const cancelCall = runTaskCancel(
      parent.manager,
      { task_id: childA.task_id, reason: "slow firstEnd" },
      parent.sessionId,
    )
    await waitForCondition(
      () => cancelBoundClock.pending() === 1,
      "independent 180s deadline armed before firstEnd finishes",
    )
    const promptB = world.host.waitForCommand("prompt")
    nowMs += 180_000
    cancelBoundClock.expire()
    await bounded(promptB, "Task B starts at 180s while firstEnd is still hung")
    await parent.manager.whenLaunched?.(childB.task_id)

    // then
    expect(cancelBoundClock.scheduledMs()).toEqual([180_000])
    expect(parent.store.load(childA.task_id)?.status).toBe("running")
    expect(parent.store.load(childA.task_id)?.cancel_requested?.unconfirmed_at).toBeDefined()
    expect(concurrencyOf(parent).leaseState(childA.task_id, childA.notification.run_epoch)).toBeUndefined()
    expect(parent.store.load(childB.task_id)?.status).toBe("running")
    expect(parent.store.load(childC.task_id)?.status).toBe("pending")

    // when
    holdList = false
    world.host.failReply("close_session", undefined)
    listGate.resolve()
    const settled = await cancelCall
    await bounded(sessionA.processExit ?? Promise.resolve(), "Task A exits once firstEnd completes")

    // then
    expect(settled.details).toMatchObject({ kind: "cancelled", task_id: childA.task_id })
    expect(hostHolds(world, childA)).toBe(false)
    expect(parent.store.load(childB.task_id)?.status).toBe("running")
    expect(parent.store.load(childC.task_id)?.status).toBe("pending")
    expect(concurrencyOf(parent).getCount(HOST_CHILD_MODEL)).toBe(1)
  })

  test("#given app restarts 60s after cancel while host is silent #when remaining 120s elapses #then task transitions to stop_unconfirmed at requested_at + 180s and never sticks cancelling", async () => {
    // given
    const world = await startHostWorld({ sessionProcesses: true, transcripts: true })
    worlds.push(world)
    let nowMs = Date.parse("2026-12-22T07:00:00.000Z")
    let listFails = false
    const parent1 = world.connect("parent-restart-60s", {
      settings: { default_concurrency: 1, global_concurrency: 1 },
      reattachDelaysMs: [0, 0],
      recoveryClock: manualRecoveryClock(),
      cancelBoundClock: manualRecoveryClock(),
      now: () => nowMs,
      failListSessions: () => listFails,
    })
    await parent1.startChildren(1)
    const childA = recordAt(parent1, 0)
    const sessionA = sessionOf(world, childA)
    world.host.withholdReply("open_session")
    listFails = true
    const reopenAsked = world.host.waitForCommand("open_session")
    world.host.cutConnections()
    await reopenAsked
    await runTaskCancel(
      parent1.manager,
      { task_id: childA.task_id, reason: "cancel before +60s restart" },
      parent1.sessionId,
    )

    // when
    nowMs += 60_000
    await parent1.lifecycle.suspendOnSessionShutdown({ parentSessionId: parent1.sessionId, reason: "restart" })
    parent1.lifecycle.dispose?.()
    const restartBoundClock = manualRecoveryClock()
    const parent2 = world.connect("parent-restart-60s", {
      settings: { default_concurrency: 1, global_concurrency: 1 },
      reattachDelaysMs: [0, 0],
      recoveryClock: manualRecoveryClock(),
      cancelBoundClock: restartBoundClock,
      now: () => nowMs,
      failListSessions: () => listFails,
    })
    await parent2.lifecycle.reconcileOnSessionStart(parent2.sessionId)

    // then
    expect(parent2.store.load(childA.task_id)?.status).toBe("running")
    expect(parent2.store.load(childA.task_id)?.cancel_requested?.unconfirmed_at).toBeUndefined()
    expect(restartBoundClock.scheduledMs()).toEqual([120_000])

    // when
    nowMs += 120_000
    restartBoundClock.expire()

    // then
    expect(parent2.store.load(childA.task_id)?.status).toBe("running")
    expect(parent2.store.load(childA.task_id)?.cancel_requested?.unconfirmed_at).toBeDefined()

    // when
    listFails = false
    world.host.allowReply("open_session")
    await parent2.lifecycle.notifyHostReachable?.(world.host.socketPath)
    await bounded(sessionA.processExit ?? Promise.resolve(), "orphan exits on reconnect")

    // then
    expect(parent2.store.load(childA.task_id)?.status).toBe("cancelled")
    expect(hostHolds(world, childA)).toBe(false)
  })
})
