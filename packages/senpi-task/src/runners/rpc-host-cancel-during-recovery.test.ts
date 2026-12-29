import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"

import { cleanupProjects } from "../manager/__fixtures__/manager-fakes"
import { runTaskCancel } from "../tools/control/cancel"
import type { ReattachOutcomeInfo } from "./rpc-host/handle-reattach"
import {
  PARENT_SESSION,
  startRealHostRecoveryWorld,
  type RealHostRecoveryWorld,
} from "./rpc-host/__fixtures__/real-host-recovery-world"

// A real senpi host process starts per case; its cold start is most of this budget.
const BUDGET_MS = 30_000
setDefaultTimeout(BUDGET_MS)

const worlds: RealHostRecoveryWorld[] = []

function within<T>(work: Promise<T>, what: string): Promise<T> {
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error(`waited ${BUDGET_MS / 2} ms for ${what}`)), BUDGET_MS / 2),
    ),
  ])
}

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.dispose()
  cleanupProjects()
})

// A task host runs only off Windows: there the runner falls back to a per-child process and no transport recovery exists.
describe.skipIf(process.platform === "win32")("cancellation while transport recovery reads state", () => {
  test("#given a child whose transport recovery waits on a held state read #when the child is cancelled #then the recovery ends without that answer, the session is ended on the host, and nothing reopens it", async () => {
    // given
    const recoveryEnded = Promise.withResolvers<ReattachOutcomeInfo>()
    // Past its close grace, task_cancel confirms the end over a second connection, which opens the session to close it
    // (#17468, rpc-host-cancel-late-confirmation.test.ts). A slow host must not reach it here: only the recovery is counted.
    const world = await startRealHostRecoveryWorld(
      { onReattachOutcome: (info) => recoveryEnded.resolve(info) },
      { closeGraceMs: BUDGET_MS / 3 },
    )
    worlds.push(world)
    const taskId = await world.startChild()
    await within(world.providers.held, "the child's turn to reach its provider")
    const releaseState = world.proxy.holdReplies("get_state")
    const stateAsked = world.proxy.nextCommand("get_state")
    world.proxy.cut()
    await within(stateAsked, "the recovery's state read")
    const opensBeforeCancel = world.proxy.commandCount("open_session")
    const closesBeforeCancel = world.proxy.commandCount("close_session")

    // when
    const cancelled = await within(runTaskCancel(world.manager, { task_id: taskId }, PARENT_SESSION), "task_cancel")
    const ended = await within(recoveryEnded.promise, "the recovery to end")
    const stopped = await within(world.manager.waitFor(taskId), "the cancelled record")
    releaseState()

    // then
    expect(["cancel_pending", "cancelled"]).toContain(cancelled.details.kind)
    expect(ended).toMatchObject({ taskId, outcome: "cancelled" })
    expect(stopped.status).toBe("cancelled")
    expect(world.proxy.commandCount("open_session")).toBe(opensBeforeCancel)
    expect(world.proxy.commandCount("close_session")).toBeGreaterThan(closesBeforeCancel)
  })
})
