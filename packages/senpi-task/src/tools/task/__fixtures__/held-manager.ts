import { onTestFinished } from "bun:test"
import { AdmissionBarrier } from "../../../pause/admission-barrier"
import { nativeChildPausePort } from "../../../pause/native-child-pause"
import { InProcessRunner } from "../../../runners/in-process"
import { createFakeSession } from "../../../runners/in-process-child-spec.test-support"
import { createTaskRecordStore } from "../../../store"
import { ownedTaskState } from "../../../store/__fixtures__/owned-task-state"
import { createTaskManager } from "../../../manager/manager"
import { createInProcessManagedRunner } from "../../../manager/runner"
import { categoryPlanner, cleanupProjects, settings, tempProject } from "../../../manager/__fixtures__/manager-fakes"

export function heldManager(beforeCreation = false) {
  const cwd = tempProject()
  const barrier = new AdmissionBarrier()
  const child = createFakeSession()
  const held: string[] = []
  let creations = 0
  let resumed = 0
  if (beforeCreation) barrier.close("root", 1)
  const runner = createInProcessManagedRunner(
    new InProcessRunner({
      createSession: async () => {
        creations++
        barrier.close("root", 1)
        return Object.assign(child.session, {
          pauseView: { records: [{ kind: "inherited_hold", parentSessionId: "root" }] },
          pauseForRun: async () => ({ childSeq: 4 }),
          holdInput: (input: { text: string }) => {
            held.push(input.text)
            return { kind: "held" as const, entryId: "first-prompt", duplicate: false }
          },
          resumeForRun: async () => {
            resumed++
            const prompt = held.shift()
            if (prompt === undefined) throw new Error("no retained first prompt")
            void child.session.prompt(prompt)
            child.emit({ type: "agent_start" })
            return { released: true, otherHoldLive: false, turnId: "resumed" }
          },
        })
      },
    }),
  )
  const manager = createTaskManager({
    cwd,
    store: createTaskRecordStore(ownedTaskState(cwd)),
    config: settings(),
    planner: categoryPlanner(),
    runners: { "in-process": runner, process: runner },
    admissionBarrier: barrier,
    childPausePort: nativeChildPausePort,
  })
  onTestFinished(async () => {
    await Promise.all(manager.list({ scope: "all" }).map(({ record }) => manager.cancelTask(record.task_id)))
    manager.workpools.dispose()
    cleanupProjects()
  })
  return { manager, barrier, child, held, creations: () => creations, resumed: () => resumed }
}
