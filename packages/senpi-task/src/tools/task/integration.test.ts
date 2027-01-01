import { afterEach, describe, expect, test } from "bun:test"

import { OmoTaskSettingsSchema, type OmoConfig } from "@oh-my-opencode/omo-config-core"
import { Value } from "typebox/value"

import { categoryPlanner, cleanupProjects, makeManager } from "../../manager/__fixtures__/manager-fakes"
import type { ChildPlanner, ManagerStartSpec, TaskManager } from "../../manager"
import { buildTaskExecute } from "./execute"
import { createTaskTool } from "./tool"
import type { TaskToolContext, TaskToolDeps } from "./types"

const OMO_CONFIG: OmoConfig = { categories: {}, agents: {} }

const CTX: TaskToolContext = {
  cwd: "/work/project",
  sessionManager: { getSessionId: () => "parent-session-1" },
}

function deps(manager: TaskManager): TaskToolDeps {
  return { manager, omoConfig: OMO_CONFIG, agents: {}, loadSkills: () => ({ prepend: "", resolved: [], missing: [] }) }
}

afterEach(() => {
  cleanupProjects()
})

describe("task tool over the real TaskManager", () => {
  for (const placement of ["single", "item", "inherited"] as const) {
    test.each([false, true])(
      `#given the exact padded ${placement} call and isolation setting=%s #when prepared and executed #then children start without isolation fields`,
      async (enabled) => {
        // given
        const config = OmoTaskSettingsSchema.parse({ isolation: { enabled } })
        const specs: ManagerStartSpec[] = []
        const planner = categoryPlanner()
        const { manager, store, inProcess, project } = makeManager({
          config,
          planner: (spec) => {
            specs.push(spec)
            return planner(spec)
          },
        })
        const tool = createTaskTool({ ...deps(manager), omoConfig: { task: config } })
        const padding = {
          isolated: false,
          apply: false,
          merge: "patch",
          subagent_type: "",
          model: "",
          tasks: [],
          tools: [],
        }
        const raw = {
          category: "quick",
          run_in_background: true,
          ...padding,
          ...(placement === "single"
            ? { prompt: "Inspect" }
            : {
                prompt: "",
                tasks: ["first", "second"].map((name) => ({
                  ...(placement === "item" ? padding : { subagent_type: "", model: "" }),
                  prompt: `Inspect ${name}`,
                  name,
                })),
              }),
        }
        if (tool.prepareArguments === undefined) throw new Error("Missing task argument preparation")

        // when
        const params = tool.prepareArguments(raw)
        expect(Value.Check(tool.parameters, params)).toBe(true)
        const result = await tool.execute("padded", params, undefined, undefined, {
          ...CTX,
          cwd: project,
        } as Parameters<typeof tool.execute>[4])

        // then
        expect(result.details.status).toBe("running")
        const ids = result.details.items?.map((item) => item.task_id) ?? [result.details.task_id]
        expect(ids).toHaveLength(placement === "single" ? 1 : 2)
        expect(inProcess.startedSpecs).toHaveLength(ids.length)
        expect(specs).toHaveLength(ids.length)
        for (const spec of specs) {
          expect(spec.isolated).toBe(false)
          expect(spec).not.toHaveProperty("apply")
          expect(spec).not.toHaveProperty("merge")
          expect(spec).not.toHaveProperty("model")
          expect(spec).not.toHaveProperty("subagent_type")
          expect(spec).not.toHaveProperty("kernelTools")
        }
        for (const id of ids) {
          const record = store.load(id)
          expect(record).toMatchObject({
            status: "running",
            category: "quick",
            model: "anthropic/claude",
            background_mode: "background",
          })
          expect(record?.spawn_spec).toBeDefined()
          for (const value of [record, record?.spawn_spec]) {
            expect(value).not.toHaveProperty("isolation")
            expect(value).not.toHaveProperty("apply")
            expect(value).not.toHaveProperty("merge")
          }
          await manager.cancelTask(id, "test cleanup")
        }
      },
    )
  }

  test("#given a background spawn #when driven end to end #then the engine start API persists a running record and returns its st_ id", async () => {
    // given the real manager + real store (no raw store writes from the tool layer)
    const { manager, store, inProcess } = makeManager()
    const execute = buildTaskExecute(deps(manager))

    // when
    const result = await execute(
      "call-1",
      { prompt: "explore", category: "quick", run_in_background: true },
      undefined,
      undefined,
      CTX,
    )

    // then the tool drove manager.start with the caller session, and the record landed in the store
    const taskId = result.details.task_id
    expect(taskId.startsWith("st_")).toBe(true)
    expect(inProcess.startedSpecs[0]?.parentSessionId).toBe("parent-session-1")
    expect(inProcess.startedSpecs[0]?.prompt).toBe("explore")
    const record = store.load(taskId)
    expect(record).not.toBeNull()
    if (record === null) throw new Error("expected a persisted record")
    expect(record.status).toBe("running")
    expect(record.category).toBe("quick")
  })

  test("#given both targets #when driven #then the engine start API is never reached", async () => {
    // given
    const { manager, inProcess } = makeManager()
    const execute = buildTaskExecute(deps(manager))

    // when
    const result = await execute(
      "call-2",
      { prompt: "p", category: "quick", subagent_type: "momus" },
      undefined,
      undefined,
      CTX,
    )

    // then
    expect(result.details.status).toBe("invalid_arguments")
    expect(inProcess.startedSpecs).toHaveLength(0)
  })

  test("#given an unknown category #when the planner rejects it #then the tool reports the available categories", async () => {
    // given a planner that rejects the target with the available list
    const planner: ChildPlanner = () => ({
      kind: "error",
      error: { code: "unknown_target", message: 'Category "ghost" not found', availableCategories: ["quick", "deep"] },
    })
    const { manager } = makeManager({ planner })
    const execute = buildTaskExecute(deps(manager))

    // when
    const result = await execute("call-3", { prompt: "p", category: "ghost" }, undefined, undefined, CTX)

    // then
    expect(result.details.status).toBe("plan_error")
    const text = result.content[0]?.type === "text" ? result.content[0].text : ""
    expect(text).toContain("quick")
    expect(text).toContain("deep")
  })
})
