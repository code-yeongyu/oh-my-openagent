import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ManagedChildHandle, ManagedRunner, ManagedStartSpec, RunnerOutcome } from "@oh-my-opencode/senpi-task"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentContext } from "../../extension/types"
import type { RunnerBuildContext, TaskRunnerFactories } from "./engine"
import { createTaskComponent } from "./index"
import { createTeamServiceTestModelRegistry } from "./team-service-test-model-registry"

// What the task component hands its engine, read where a child is launched (omo#10378, #9560): the allow-list each
// launch reads, and the agent prompt appends the planner resolves a child's instructions from.

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function project(config: unknown): string {
  const cwd = mkdtempSync(join(tmpdir(), "omo-senpi-task-wiring-"))
  roots.push(cwd)
  mkdirSync(join(cwd, ".omo"), { recursive: true })
  writeFileSync(join(cwd, ".omo", "omo.json"), `${JSON.stringify(config)}\n`)
  return cwd
}

function capturing(): { factories: TaskRunnerFactories; contexts: RunnerBuildContext[]; specs: ManagedStartSpec[] } {
  const contexts: RunnerBuildContext[] = []
  const specs: ManagedStartSpec[] = []
  const runner = (context: RunnerBuildContext): ManagedRunner => {
    contexts.push(context)
    return {
      start: (spec) => {
        specs.push(spec)
        const handle: ManagedChildHandle = {
          task_id: spec.taskId,
          sessionId: undefined,
          pid: undefined,
          steer: () => Promise.resolve(),
          followUp: () => Promise.resolve(),
          abort: () => Promise.resolve(),
          subscribe: () => () => {},
          waitForOutcome: () => new Promise<RunnerOutcome>(() => {}),
          lastAssistantText: () => undefined,
          dispose: () => Promise.resolve(),
        }
        return Promise.resolve(handle)
      },
    }
  }
  return { factories: { inProcess: runner, process: runner }, contexts, specs }
}

function ctxFor(pi: FakeExtensionAPI): ComponentContext {
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
  return { logger, config: { getFlag: (name) => pi.getFlag(name) }, getCapturedTools: () => [] }
}

async function registered(cwd: string) {
  const pi = new FakeExtensionAPI()
  const capture = capturing()
  await createTaskComponent({
    resolveCwd: () => cwd,
    loadJobWidgetHost: async () => ({}),
    runnerFactories: capture.factories,
  }).register(pi, ctxFor(pi))
  return { pi, ...capture }
}

describe("the task component's engine wiring", () => {
  test("#given task.allowedProviders narrowed after registration #when a child launch reads the allow-list #then it reads the narrowed list at once", async () => {
    // given
    const cwd = project({ task: { allowedProviders: ["opencodex", "omo-mock"] } })
    const { contexts } = await registered(cwd)
    expect(contexts.length).toBeGreaterThan(0)
    expect(contexts[0]?.allowedProviders?.()).toEqual(["opencodex", "omo-mock"])

    // when - narrowed inside the planner's cache window
    writeFileSync(join(cwd, ".omo", "omo.json"), `${JSON.stringify({ task: { allowedProviders: ["opencodex"] } })}\n`)

    // then
    for (const context of contexts) expect(context.allowedProviders?.()).toEqual(["opencodex"])
  })

  // LEAD read of #16403 (F3): a malformed list saved mid-session is rejected as a reload, but that must never leave the
  // session less restricted than a fresh load of the same file, which allows nothing.
  test.each([
    ["a malformed list over no list", undefined],
    ["a malformed list over a list", ["opencodex"]],
  ] as const)(
    "#given %s #when the next child launch reads the list #then it allows nothing",
    async (_label, before) => {
      // given
      const cwd = project(before === undefined ? {} : { task: { allowedProviders: before } })
      const { contexts } = await registered(cwd)
      expect(contexts[0]?.allowedProviders?.()).toEqual(before)

      // when - saved as a string, not a list
      writeFileSync(join(cwd, ".omo", "omo.json"), `${JSON.stringify({ task: { allowedProviders: "opencodex" } })}\n`)

      // then
      for (const context of contexts) expect(context.allowedProviders?.()).toEqual([])
    },
  )

  // #9560: a file:// prompt_append is resolved by the component, not read from omo.json by the engine, so it reaches a
  // child only if the component hands the resolved appends to its engine.
  test("#given a file:// prompt_append for an agent #when the task tool spawns that agent #then the child's instructions end with the file's text", async () => {
    // given
    const cwd = project({ agents: { explore: { model: "omo-mock/mock-1", prompt_append: "file://./append.md" } } })
    writeFileSync(join(cwd, "append.md"), "Read the diff first.")
    const { pi, specs } = await registered(cwd)
    const sessionCtx = {
      cwd,
      modelRegistry: createTeamServiceTestModelRegistry(),
      sessionManager: { getSessionId: () => "session-a", getSessionFile: () => undefined },
    }
    await pi.dispatch("session_start", { type: "session_start", reason: "startup" }, sessionCtx)
    const taskTool = pi.tools.find((entry) => entry["name"] === "task")
    const execute = taskTool?.["execute"]
    if (typeof execute !== "function") throw new Error("the task tool is not registered")

    // when
    await Reflect.apply(execute, taskTool, [
      "call-1",
      { prompt: "look around", subagent_type: "explore", run_in_background: true },
      undefined,
      undefined,
      sessionCtx,
    ])

    // then
    expect(specs).toHaveLength(1)
    expect(specs[0]?.instructions?.endsWith("\nRead the diff first.")).toBe(true)
  })
})
