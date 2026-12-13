import { afterEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { loadOmoConfig } from "@oh-my-opencode/omo-config-core"
import type {
  ExecutionMode,
  ManagedChildHandle,
  ManagedRunner,
  ManagedStartSpec,
  RunnerOutcome,
} from "@oh-my-opencode/senpi-task"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { composeTaskEngine, type RunnerBuildContext, type TaskRunnerFactories } from "./engine"
import { createTeamServiceTestModelRegistry } from "./team-service-test-model-registry"

const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "omo-senpi-engine-routing-"))
  tempRoots.push(dir)
  return dir
}

// A never-settling outcome handle: the routing test only asserts WHICH runner received the spec, so
// the child must not transition to terminal and clear the live bookkeeping before the assertion runs.
function fakeHandle(spec: ManagedStartSpec, pid: number | undefined): ManagedChildHandle {
  return {
    task_id: spec.taskId,
    sessionId: undefined,
    pid,
    steer: () => Promise.resolve(),
    followUp: () => Promise.resolve(),
    abort: () => Promise.resolve(),
    subscribe: () => () => {},
    waitForOutcome: () => new Promise<RunnerOutcome>(() => {}),
    lastAssistantText: () => undefined,
    dispose: () => Promise.resolve(),
  }
}

type Spy = { readonly mode: ExecutionMode; readonly specs: ManagedStartSpec[]; readonly runner: ManagedRunner }

function spyRunner(mode: ExecutionMode, pid: number | undefined): Spy {
  const specs: ManagedStartSpec[] = []
  const runner: ManagedRunner = {
    start: (spec) => {
      specs.push(spec)
      return Promise.resolve(fakeHandle(spec, pid))
    },
  }
  return { mode, specs, runner }
}

function composeWithSpies(): { inProcess: Spy; process: Spy; engine: ReturnType<typeof composeTaskEngine> } {
  const cwd = tempProject()
  const inProcess = spyRunner("in-process", undefined)
  const process = spyRunner("process", 4242)
  const runnerFactories: TaskRunnerFactories = {
    inProcess: () => inProcess.runner,
    process: () => process.runner,
  }
  const engine = composeTaskEngine({
    pi: new FakeExtensionAPI(),
    omoConfig: loadOmoConfig({ cwd }).config,
    cwd,
    sharedParentTools: () => [],
    runnerFactories,
  })
  // A live session captures its model registry before any spawn is planned; an explicit pin resolves against it.
  engine.runtime.captureFrom({ modelRegistry: createTeamServiceTestModelRegistry() })
  return { inProcess, process, engine }
}

describe("task engine runner routing", () => {
  it("#given an invalid event task id #when the adapter appends an audit event #then store rejection is contained", () => {
    // given
    const { engine } = composeWithSpies()

    // when / then
    expect(() => engine.appendTaskEvent("not-a-task-id", { type: "probe", payload: {} })).not.toThrow()
  })

  it("#given a process-mode spawn #when the manager launches #then the process runner receives the spec and the in-process runner does not", async () => {
    // given the engine wired with distinct in-process and process runner spies
    const { inProcess, process, engine } = composeWithSpies()

    // when a task is started in process execution mode (explicit model bypasses the registry)
    const result = await engine.manager.start({
      prompt: "do the process work",
      parent_session_id: "session-a",
      depth: 0,
      execution_mode: "process",
      model: "omo-mock/mock-1",
      run_in_background: true,
    })

    // then the process runner got exactly one spec and the in-process runner got none
    expect(result.kind).toBe("started")
    expect(process.specs).toHaveLength(1)
    expect(inProcess.specs).toHaveLength(0)
  })

  it("#given an in-process spawn #when the manager launches #then the in-process runner receives the spec and the process runner does not", async () => {
    // given the same distinct-runner wiring
    const { inProcess, process, engine } = composeWithSpies()

    // when a task is started in in-process execution mode
    const result = await engine.manager.start({
      prompt: "do the in-process work",
      parent_session_id: "session-a",
      depth: 0,
      execution_mode: "in-process",
      model: "omo-mock/mock-1",
      run_in_background: true,
    })

    // then only the in-process runner was used
    expect(result.kind).toBe("started")
    expect(inProcess.specs).toHaveLength(1)
    expect(process.specs).toHaveLength(0)
  })
})

// omo#10378: the engine's own launch refusal is a second layer under the provider-request gate. Composed without an
// allow-list, it still reads task.allowedProviders from its config, never "no list".
describe("task engine allow-list without one passed in", () => {
  it("#given task.allowedProviders in omo.json and no allowedProviders dep #when the runners are built #then each reads the configured list", () => {
    // given
    const cwd = tempProject()
    const contexts: RunnerBuildContext[] = []
    const capture = (mode: ExecutionMode) => (context: RunnerBuildContext) => {
      contexts.push(context)
      return spyRunner(mode, undefined).runner
    }

    mkdirSync(join(cwd, ".omo"), { recursive: true })
    writeFileSync(join(cwd, ".omo", "omo.json"), `${JSON.stringify({ task: { allowedProviders: ["opencodex"] } })}\n`)

    // when
    composeTaskEngine({
      pi: new FakeExtensionAPI(),
      omoConfig: loadOmoConfig({ cwd }).config,
      cwd,
      sharedParentTools: () => [],
      runnerFactories: { inProcess: capture("in-process"), process: capture("process") },
    })

    // then
    expect(contexts).toHaveLength(2)
    for (const context of contexts) expect(context.allowedProviders?.()).toEqual(["opencodex"])
  })
})
