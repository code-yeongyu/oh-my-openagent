import { afterEach, describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

import { createManagerResidencyRegistry } from "../../../omo-senpi/src/components/task/residency-registry"
import { createTaskLifecycle } from "../lifecycle/create"
import { NO_HOST_ENDPOINT } from "../lifecycle/host-session"
import type { IdleReclaimerScheduler } from "../lifecycle/port"
import { hostRunnerHarness } from "../runners/rpc-host.test-support"
import type { ResolvedModelRecord } from "../state"
import { createTaskRecordStore } from "../store"
import { ownedTaskState } from "../store/__fixtures__/owned-task-state"
import { FAKE_HOST_KEY_ROOT } from "../runners/rpc-host/__fixtures__/fake-host-key-root"
import { adaptRpcHandle } from "./child-handle"
import { baseSpec, cleanupProjects, launchSettled, settings, tempProject } from "./__fixtures__/manager-fakes"
import { createTaskManager } from "./manager"
import type { ManagedRunner } from "./types"

// #16901: right after a usage-limit failure the daemon is still settling the failed turn, so its answer to
// close_session can come after hostCloseTimeoutMs. The handoff ended the task although the close landed.

const CLOSE_TIMEOUT_MS = 1_000
const HANDOFF_GRACE_MS = 2_000

const harness = hostRunnerHarness()

afterEach(async () => {
  await harness.release()
  cleanupProjects()
})

function rung(id: string): ResolvedModelRecord {
  return { source: "category", provider: "test", model_id: id, display: `test/${id}` }
}

/** Close timers fire only when the test fires them; `armed(ms)` resolves once a timer of that length exists. */
function manualCloseClock() {
  const timers: Array<{ readonly delayMs: number; readonly fire: () => void }> = []
  const waiting: Array<{ readonly delayMs: number; readonly resolve: () => void }> = []
  const scheduler: IdleReclaimerScheduler = {
    setInterval: (fire, delayMs) => {
      timers.push({ delayMs, fire })
      for (const waiter of waiting.filter((entry) => entry.delayMs === delayMs)) waiter.resolve()
      return {}
    },
    clearInterval: () => undefined,
  }
  return {
    scheduler,
    armed: (delayMs: number): Promise<void> =>
      timers.some((timer) => timer.delayMs === delayMs)
        ? Promise.resolve()
        : new Promise((resolve) => waiting.push({ delayMs, resolve })),
    fire: (delayMs: number) => timers.find((timer) => timer.delayMs === delayMs)?.fire(),
  }
}

describe("runtime fallback whose failed-rung close is answered late (#16901)", () => {
  test("#given the daemon answers close_session after the close timeout #when the answer lands within the handoff grace #then the next rung runs and the task completes", async () => {
    // given
    const project = tempProject()
    const store = createTaskRecordStore(ownedTaskState(project))
    const clock = manualCloseClock()
    const host = await harness.fakeHost()
    const rpc = harness.runnerOver(host, { closeGraceMs: 50 })
    const runner: ManagedRunner = {
      start: async (spec) =>
        adaptRpcHandle(
          await rpc.start({
            task_id: spec.taskId,
            cwd: project,
            state_dir: spec.stateDir,
            prompt: spec.prompt,
            model: spec.model,
          }),
        ),
    }
    const config = settings()
    const manager = createTaskManager({
      store,
      config,
      cwd: project,
      runners: { process: runner, "in-process": runner },
      planner: () => ({
        kind: "resolved",
        plan: {
          model: "test/old",
          requested_model: rung("old"),
          resolved_model: rung("old"),
          fallback_models: [rung("next")],
        },
      }),
      destruction: { destroyResidentTask: (taskId, cause) => lifecycle.destroyResidentTask(taskId, cause) },
    })
    const lifecycle = createTaskLifecycle({
      hostEndpoint: NO_HOST_ENDPOINT,
      store,
      config,
      registry: createManagerResidencyRegistry(() => manager),
      idleReclaimerScheduler: { setInterval: () => ({}), clearInterval: () => undefined },
      hostCloseScheduler: clock.scheduler,
      hostCloseTimeoutMs: CLOSE_TIMEOUT_MS,
      fallbackHandoffCloseGraceMs: HANDOFF_GRACE_MS,
      hostKeyRoot: FAKE_HOST_KEY_ROOT,
    })
    const task = await manager.start(baseSpec({ execution_mode: "process" }))
    if (task.kind !== "started") throw new Error("expected the task to start")
    await launchSettled(manager, task.task_id)
    const [original] = host.sessions()
    if (original === undefined) throw new Error("expected the failed rung's session")
    const releaseClose = host.holdReply("close_session")
    const closeAsked = clock.armed(CLOSE_TIMEOUT_MS)
    const settled = manager.waitFor(task.task_id, { signal: AbortSignal.timeout(10_000) })

    try {
      // when
      host.emitRecord(original.routingId, {
        type: "message_end",
        message: { role: "assistant", content: [], stopReason: "error", errorMessage: "usage limit reached" },
      })
      host.emitRecord(original.routingId, { type: "agent_end", willRetry: false, messages: [] })
      host.emitRecord(original.routingId, { type: "agent_idle" })
      await closeAsked
      clock.fire(CLOSE_TIMEOUT_MS)
      await Promise.race([
        clock.armed(HANDOFF_GRACE_MS),
        settled.then((record) => {
          throw new Error(`the task ended (${record.status}) before the handoff waited for the late close`)
        }),
      ])
      const nextOpened = host.waitForCommand("open_session")
      releaseClose()
      await nextOpened
      await launchSettled(manager, task.task_id)
      const next = host.sessions().find((session) => session.sessionPath !== original.sessionPath)
      if (next === undefined) throw new Error("expected the next rung's session")
      host.completeTurn(next.routingId, "NEXT RUNG RESULT")
      const record = await settled

      // then
      expect(record).toMatchObject({ status: "completed", model: "test/next", final_response: "NEXT RUNG RESULT" })
      const events = readFileSync(join(store.stateDir, "logs", `${task.task_id}.jsonl`), "utf8")
      expect(events).toContain('"type":"task_model_fallback"')
      expect(events).not.toContain('"type":"task_fallback_teardown_failed"')
      expect(host.sessions().map((session) => session.sessionPath)).not.toContain(original.sessionPath)
    } finally {
      releaseClose()
      for (const id of manager.residentTaskIds()) manager.forget(id, { path: "end" })
      lifecycle.dispose?.()
      manager.workpools.dispose()
    }
  })
})
