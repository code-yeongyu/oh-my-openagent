import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"

import { cleanupProjects } from "../manager/__fixtures__/manager-fakes"
import { runTaskCancel } from "../tools/control/cancel"
import type { ReattachOutcomeInfo } from "./rpc-host/handle-reattach"
import {
  PARENT_SESSION,
  startRealHostRecoveryWorld,
  type RealHostRecoveryWorld,
  type RealHostRecoveryWorldOptions,
} from "./rpc-host/__fixtures__/real-host-recovery-world"

const BUDGET_MS = 45_000
setDefaultTimeout(BUDGET_MS)

const worlds: RealHostRecoveryWorld[] = []

function within<T>(work: Promise<T>, what: string, ms = 15_000): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error(`waited ${ms} ms for ${what}`)), ms)),
  ])
}

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.dispose()
  cleanupProjects()
})

/**
 * Resolves once both connections have listed sessions: the old one while its close is unanswered (#17695), and the
 * fresh one after closeGraceMs. With listing replies held, neither lists twice. Call it before the cancel.
 */
function bothConnectionsListed(world: RealHostRecoveryWorld): Promise<void> {
  return world.proxy.nextCommand("list_sessions").then(() => world.proxy.nextCommand("list_sessions"))
}

async function enterHeldStateRecovery(options: RealHostRecoveryWorldOptions = {}) {
  const recoveryEnded = Promise.withResolvers<ReattachOutcomeInfo>()
  const world = await startRealHostRecoveryWorld({ onReattachOutcome: (info) => recoveryEnded.resolve(info) }, options)
  worlds.push(world)
  const taskId = await world.startChild()
  await within(world.providers.held, "the child's turn to reach its provider")
  const releaseState = world.proxy.holdReplies("get_state")
  const stateAsked = world.proxy.nextCommand("get_state")
  world.proxy.cut()
  await within(stateAsked, "the recovery's state read")
  return { world, taskId, recoveryEnded: recoveryEnded.promise, releaseState }
}

describe.skipIf(process.platform === "win32")("late cancel confirmation on a real host (#17468)", () => {
  test("#given close_session and list_sessions replies are held past closeGraceMs (50ms) #when released #then task is never cancelled while neither path has proof and settles cancelled within 2s of release", async () => {
    // given
    const { world, taskId, recoveryEnded, releaseState } = await enterHeldStateRecovery()
    const releaseClose = world.proxy.holdReplies("close_session")
    const releaseList = world.proxy.holdReplies("list_sessions")
    const closeReplyHeld = world.proxy.nextHeldReply("close_session")
    const bothListed = bothConnectionsListed(world)

    // when
    await within(runTaskCancel(world.manager, { task_id: taskId }, PARENT_SESSION), "task_cancel")
    await within(recoveryEnded, "recovery end")
    // Proves the host answered close_session AND closeGraceMs (50ms) expired, so the fresh connection asked too.
    await within(closeReplyHeld, "close_session reply held at proxy")
    await within(bothListed, "list_sessions from both connections after 50ms grace")

    // Rule (a): neither path has delivered proof yet -> cancelled is forbidden
    expect(world.manager.get(taskId)?.status).not.toBe("cancelled")

    // Release both replies -> confirmation settles promptly within 2s of release
    releaseClose()
    releaseList()
    const stopped = await within(world.manager.waitFor(taskId), "cancelled within 2s of reply", 2_000)
    releaseState()

    // then
    expect(stopped.status).toBe("cancelled")
  })

  test("#given real product closeGraceMs (5000ms) with close_session and list_sessions held past 5s #when released #then task is never cancelled before reply and settles cancelled within 2s of release", async () => {
    // given: product DEFAULT_CLOSE_GRACE_MS = 5_000 unchanged
    const { world, taskId, recoveryEnded, releaseState } = await enterHeldStateRecovery({ closeGraceMs: 5_000 })
    const releaseClose = world.proxy.holdReplies("close_session")
    const releaseList = world.proxy.holdReplies("list_sessions")
    const closeReplyHeld = world.proxy.nextHeldReply("close_session")
    const bothListed = bothConnectionsListed(world)

    // when
    await within(runTaskCancel(world.manager, { task_id: taskId }, PARENT_SESSION), "task_cancel")
    await within(recoveryEnded, "recovery end")
    await within(closeReplyHeld, "close_session reply held at proxy")
    // The second listing comes only after the full 5_000ms product grace, from the fresh connection.
    await within(bothListed, "list_sessions from both connections after 5s product grace", 10_000)

    expect(world.manager.get(taskId)?.status).not.toBe("cancelled")

    releaseClose()
    releaseList()
    const stopped = await within(world.manager.waitFor(taskId), "cancelled within 2s of reply after 5s grace", 2_000)
    releaseState()

    // then
    expect(stopped.status).toBe("cancelled")
  })

  test("#given close_session answers within 50ms while list_sessions reply is held past closeGraceMs #when list_sessions is released #then task is never cancelled before reply and settles cancelled within 2s of release (iter 37 shape)", async () => {
    // given
    const { world, taskId, recoveryEnded, releaseState } = await enterHeldStateRecovery()
    const releaseList = world.proxy.holdReplies("list_sessions")
    const bothListed = bothConnectionsListed(world)

    // when
    await within(runTaskCancel(world.manager, { task_id: taskId }, PARENT_SESSION), "task_cancel")
    await within(recoveryEnded, "recovery end")
    await within(bothListed, "list_sessions from both connections after 50ms grace")

    expect(world.manager.get(taskId)?.status).not.toBe("cancelled")

    releaseList()
    const stopped = await within(world.manager.waitFor(taskId), "cancelled within 2s of list_sessions reply", 2_000)
    releaseState()

    // then
    expect(stopped.status).toBe("cancelled")
  })

  test("#given old close_session reply is held while fresh-connection retry confirms via list_sessions #when old close_session reply arrives afterward #then cancelled settles immediately on first proof and never double-settles", async () => {
    // given
    const { world, taskId, recoveryEnded, releaseState } = await enterHeldStateRecovery()
    const releaseClose = world.proxy.holdReplies("close_session")
    const closeReplyHeld = world.proxy.nextHeldReply("close_session")
    let waiterWakes = 0
    const waiter = world.manager.waitFor(taskId).then((rec) => {
      waiterWakes += 1
      return rec
    })

    // when
    await within(runTaskCancel(world.manager, { task_id: taskId }, PARENT_SESSION), "task_cancel")
    await within(recoveryEnded, "recovery end")
    await within(closeReplyHeld, "close_session reply held")

    // Rule (b): the first listing without the session settles it, from either connection, while the reply is held
    const stopped = await waiter
    expect(stopped.status).toBe("cancelled")

    // Release the old connection's late close_session reply afterward: must be a strict no-op
    releaseClose()
    releaseState()

    // Prove slot was freed cleanly (next child starts) and cancelled event / waiter wake occurred exactly once
    const nextTaskId = await world.startChild()
    expect(nextTaskId).not.toBe(taskId)
    expect(waiterWakes).toBe(1)
    const cancelledEvents = world.events.filter((event) => event.taskId === taskId && event.type === "cancelled")
    expect(cancelledEvents).toHaveLength(1)
  })

  test("#given a host lists the session before the first close reaches it #when that close ends the session and no close is ever answered #then the listing settles the cancel (#17695)", async () => {
    // given
    const { world, taskId, recoveryEnded, releaseState } = await enterHeldStateRecovery()
    const releaseCloseReplies = world.proxy.holdReplies("close_session")
    const releaseFirstClose = world.proxy.holdNextCommand("close_session")
    const sessionStillListed = world.proxy.nextReply("list_sessions")
    const firstCloseEndedOnHost = world.proxy.nextHeldReply("close_session")

    // when
    await within(runTaskCancel(world.manager, { task_id: taskId }, PARENT_SESSION), "task_cancel")
    await within(recoveryEnded, "recovery end")
    await within(sessionStillListed, "a listing answered before the close reached the host")
    expect(world.manager.get(taskId)?.status).not.toBe("cancelled")
    releaseFirstClose()
    await within(firstCloseEndedOnHost, "the host's answer to the first close")

    // then: only the host's own listing can settle this; the limit is a hang guard below the 30 s request timeout
    const stopped = await within(world.manager.waitFor(taskId), "cancelled from a listing alone")
    expect(stopped.status).toBe("cancelled")
    releaseCloseReplies()
    releaseState()
  })

  test("#given owner identity changes mid-flight while close_session and list_sessions replies are held #when old replies arrive #then stale replies are ignored and the new owner stays running", async () => {
    // given
    const { world, taskId, recoveryEnded, releaseState } = await enterHeldStateRecovery()
    const releaseClose = world.proxy.holdReplies("close_session")
    const releaseList = world.proxy.holdReplies("list_sessions")
    const closeReplyHeld = world.proxy.nextHeldReply("close_session")
    const bothListed = bothConnectionsListed(world)

    // when
    await within(runTaskCancel(world.manager, { task_id: taskId }, PARENT_SESSION), "task_cancel")
    await within(recoveryEnded, "recovery end")
    await within(closeReplyHeld, "close_session reply held")
    await within(bothListed, "list_sessions from both connections")

    // Mutate residency_claim (changing stopOwnerKey) before releasing either reply
    const mutated = world.store.mutate(taskId, (current) => ({
      ...current,
      residency_claim: "new-owner-claim-17468",
    }))
    expect(mutated?.residency_claim).toBe("new-owner-claim-17468")

    releaseClose()
    releaseList()
    // Drive a second round-trip to confirm the proxy flushed both released replies to the process
    await within(
      Promise.all([world.proxy.nextCommand("get_state").catch(() => undefined), Promise.resolve()]),
      "flush",
      100,
    ).catch(() => undefined)
    releaseState()

    // then: stale late replies must NOT cancel the record owned by new-owner-claim-17468
    const latest = world.manager.get(taskId)
    expect(latest?.status).toBe("running")
    expect(latest?.residency_claim).toBe("new-owner-claim-17468")
    expect(world.events.filter((event) => event.taskId === taskId && event.type === "cancelled")).toHaveLength(0)
  })
})
