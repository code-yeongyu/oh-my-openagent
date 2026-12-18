import { afterEach, expect, test } from "bun:test"
import { createTaskManager } from "../../../../senpi-task/src/manager/manager"
import {
  baseSpec,
  categoryPlanner,
  cleanupProjects,
  launchSettled,
  settings,
  tempProject,
} from "../../../../senpi-task/src/manager/__fixtures__/manager-fakes"
import { createTaskRecordStore } from "../../../../senpi-task/src/store"
import { AdmissionBarrier } from "../../../../senpi-task/src/pause/admission-barrier"
import { nativeChildPausePort } from "../../../../senpi-task/src/pause/native-child-pause"
import type { EnginePauseState } from "../../../../senpi-task/src/pause/ports"
import { createCompletionNotifier, type ParentNotifierMessage } from "@oh-my-opencode/senpi-task"
import { createCompletionObservingStore } from "./completion-bridge"
import { backgroundChild } from "./background-run-pause.test-support"
import { createMutationNotifyingStore, type StoreMutation } from "./store-mutation-observer"
import { createEngineRunPause } from "./engine-run-pause"
import { backgroundWidgetRows } from "./status-row-format"

afterEach(cleanupProjects)

// #17152: the engine has already emitted agent_end and agent_idle. Stop has no turn left to abort.
for (const mode of ["in-process", "process"] as const) {
  for (const action of ["resume", "cancel", "cancel during pause", "cancel while detached"] as const)
    test(`#given a ${mode} child waiting on a terminal #when Stop and ${action} race #then settle without a second agent_end`, async () => {
      const cwd = tempProject()
      let observe: ((change: StoreMutation) => void) | undefined
      const backing = createTaskRecordStore({ project_dir: cwd })
      const messages: ParentNotifierMessage[] = []
      const completion = createCompletionObservingStore(backing, {
        notifier: createCompletionNotifier({
          store: backing,
          notifier: {
            enqueue: (message) => {
              messages.push(message)
            },
          },
        }),
        wasBackground: () => true,
        parentState: () => ({ kind: "idle" }),
        currentSessionId: () => "parent-1",
      })
      const store = createMutationNotifyingStore(completion, (change) => observe?.(change))
      const barrier = new AdmissionBarrier()
      const child = backgroundChild(mode)
      const { runner, acknowledge, inherited, releases, cancelled } = child
      const manager = createTaskManager({
        cwd,
        store,
        config: settings(),
        planner: categoryPlanner(),
        admissionBarrier: barrier,
        runners: { "in-process": runner, process: runner },
        childPausePort: nativeChildPausePort,
      })
      let state: EnginePauseState = { pauseSeq: 1, holds: [{ kind: "session_hold", key: "session_hold:1" }] }
      const { bridge, registry } = createEngineRunPause({
        stateDir: store.stateDir,
        manager,
        barrier,
        onMutation: (listener) => {
          observe = listener
        },
        runtime: {
          sessionId: () => "parent-1",
          releaseRunFence: (ref) => {
            state = { ...state, holds: state.holds.filter((hold) => hold.key !== `run_fence:task:${ref.id}`) }
            return true
          },
          getPauseState: () => state,
          fenceRun: (ref) => {
            state = { pauseSeq: 2, holds: [...state.holds, { kind: "run_fence", key: `run_fence:task:${ref.id}` }] }
          },
        },
      })
      const start = await manager.start(
        baseSpec({ execution_mode: mode, run_in_background: true, root_session_id: "parent-1" }),
      )
      if (start.kind !== "started") throw new Error(start.kind)
      const id = start.task_id
      try {
        await launchSettled(manager, id)
        await child.reachBackground()
        const terminal = manager.waitFor(id)
        const paused = bridge.changed("parent-1", { ...state, change: "paused" })
        await inherited.promise
        if (action !== "resume") {
          if (action === "cancel" || action === "cancel while detached") {
            acknowledge.resolve()
            await paused
          }
          if (action === "cancel while detached") observe = undefined
          const kill = manager.cancelTask(id, "/task-kill")
          acknowledge.resolve()
          await Promise.all([kill, paused])
          if (action === "cancel while detached") await bridge.restore("parent-1")
          expect((await terminal).status).toBe("cancelled")
          expect(store.load(id)?.run_pause).toBeUndefined()
          expect(cancelled).toEqual([{ parentSessionId: "parent-1", parentPauseSeq: 1, runRef: { kind: "task", id } }])
          expect(state.holds.map((h) => h.kind)).toEqual(["session_hold"])
          expect(registry.require("parent-1").participants[id]).toBeUndefined()
          await bridge.changed("parent-1", { pauseSeq: 2, holds: [], change: "resumed" })
          expect(messages).toHaveLength(0)
          expect(releases).toEqual([])
          return
        }
        state = { pauseSeq: 2, holds: [] }
        const resumed = bridge.changed("parent-1", { ...state, change: "resumed" })
        acknowledge.resolve()
        await paused
        const held = store.load(id)
        if (!held) throw new Error("missing child")
        expect(held).toMatchObject({ status: "paused", run_pause: { parent_pause_seq: 1 } })
        const row = (time: number) => backgroundWidgetRows([held], new Map([[id, "running"]]), time, undefined, 220)
        expect(row(0)[0]).toContain("paused")
        expect(row(0)).toEqual(row(Date.parse(held.created_at) + 60000))
        expect(messages).toHaveLength(0)
        await resumed
        expect(releases).toEqual([[1, 1]])
        expect(registry.require("parent-1").phase).toBe("resumed")
        expect(store.load(id)?.status).toBe("running")
        expect(store.load(id)?.run_pause).toBeUndefined()
        child.finish()
        expect(await terminal).toMatchObject({
          status: "completed",
          final_response: "finished",
          notification: { run_epoch: 0 },
        })
        expect(messages).toHaveLength(1)
        expect(store.load(id)?.notification.notified_epoch).toBe(0)
      } finally {
        acknowledge.resolve()
        await manager.cancelTask(id)
        manager.workpools.dispose()
      }
    }, 3000)
}
