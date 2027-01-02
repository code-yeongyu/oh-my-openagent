import { describe, expect, test } from "bun:test"
import { OmoTaskSettingsSchema } from "@oh-my-opencode/omo-config-core"
import { Value } from "typebox/value"
import type { ManagerStartSpec } from "../../manager"
import { normalizeTaskToolArguments } from "./argument-normalization"
import { taskCallLines } from "./call-renderer"
import { buildTaskExecute } from "./execute"
import { singleSpawnParams, buildStartSpec } from "./execute-spec"
import { TaskToolParams } from "./params"
import type { TaskToolParamsStatic } from "./params"
import { resolveSpawnItems } from "./validation"
import { CTX, createFakeManager, makeDeps } from "./__fixtures__/task-tool-fakes"

describe("isolation task parameters", () => {
  test("rejects string booleans through normalization and schema validation", () => {
    expect(Value.Check(TaskToolParams, { prompt: "Inspect", category: "quick", isolated: "yes" })).toBe(false)
    expect(() => normalizeTaskToolArguments({ prompt: "Inspect", category: "quick", isolated: "yes" })).toThrow()
    expect(() =>
      normalizeTaskToolArguments({ category: "quick", tasks: [{ prompt: "Inspect", apply: "no" }] }),
    ).toThrow()
  })

  test("batch inherits isolation options and preserves explicit false", () => {
    const prepared = normalizeTaskToolArguments({
      isolated: true,
      apply: false,
      merge: "branch",
      category: "quick",
      tasks: [{ prompt: "First" }, { prompt: "Second", isolated: false, apply: true, merge: "patch" }],
    })
    const resolved = resolveSpawnItems(prepared)
    expect(resolved.kind).toBe("ok")
    if (resolved.kind !== "ok") throw new Error(resolved.error.message)
    const [first, second] = resolved.items
    if (first === undefined || second === undefined) throw new Error("Missing batch items")
    expect(singleSpawnParams(first, true)).toMatchObject({ isolated: true, apply: false, merge: "branch" })
    expect(singleSpawnParams(second, true)).toMatchObject({ isolated: false, apply: true, merge: "patch" })
  })

  for (const placement of ["single", "item", "inherited"] as const) {
    for (const configured of [undefined, "patch", "branch"] as const) {
      for (const isolated of [undefined, false, true]) {
        for (const apply of [undefined, false, true]) {
          for (const merge of [undefined, "patch", "branch"] as const) {
            test(`#given ${placement}, default=${configured}, isolated=${isolated}, apply=${apply}, merge=${merge} #when spawning #then only effective isolation requests are refused`, async () => {
              // given
              const specs: ManagerStartSpec[] = []
              const manager = createFakeManager({
                start: async (spec) => {
                  specs.push(spec)
                  return { kind: "started", task_id: `st_${specs.length}`, status: "running", name: spec.name ?? "one" }
                },
              })
              const deps = makeDeps(manager, {
                omoConfig:
                  configured === undefined
                    ? {}
                    : {
                        task: OmoTaskSettingsSchema.parse({ isolation: { enabled: false, merge: configured } }),
                      },
              })
              const options = { isolated, apply, merge }
              const params: TaskToolParamsStatic = {
                category: "quick",
                run_in_background: true,
                ...(placement === "single"
                  ? { prompt: "Inspect", ...options }
                  : {
                      ...(placement === "inherited" ? options : {}),
                      tasks: [
                        { prompt: "First", name: "first", isolated: true },
                        { prompt: "Second", name: "second", ...(placement === "item" ? options : {}) },
                      ],
                    }),
              }
              const field =
                isolated !== undefined
                  ? undefined
                  : apply === true
                    ? "apply"
                    : merge !== undefined && merge !== (configured ?? "patch")
                      ? "merge"
                      : undefined

              // when
              const result = await buildTaskExecute(deps)("call", params, undefined, undefined, CTX)

              // then
              if (field !== undefined) {
                expect(result.details.status).toBe("invalid_arguments")
                expect(specs).toHaveLength(0)
                expect(result.details.reason).toContain(`${field}: ${JSON.stringify(options[field])}`)
                expect(result.details.reason).toContain("isolated: true")
                expect(result.details.reason).toContain("task.isolation.enabled")
                if (placement !== "single") expect(result.details.reason).toContain("Task item 1 (second)")
              } else {
                expect(result.details.status).toBe("running")
                expect(specs).toHaveLength(placement === "single" ? 1 : 2)
                const spec = specs.at(-1)
                if (isolated === true) {
                  expect(spec).toMatchObject({
                    isolated: true,
                    apply: apply ?? true,
                    merge: merge ?? configured ?? "patch",
                  })
                } else {
                  expect(spec).not.toHaveProperty("apply")
                  expect(spec).not.toHaveProperty("merge")
                  expect(spec?.isolated).toBe(isolated)
                }
              }
            })
          }
        }
      }
    }
  }

  test.each([undefined, false, true])(
    "#given enabled isolation and isolated=%s #when items override inherited options #then explicit false disables isolation",
    async (isolated) => {
      const specs: ManagerStartSpec[] = []
      const deps = makeDeps(
        createFakeManager({
          start: async (spec) => {
            specs.push(spec)
            return { kind: "started", task_id: `st_${specs.length}`, status: "running", name: "child" }
          },
        }),
        {
          omoConfig: {
            task: OmoTaskSettingsSchema.parse({ isolation: { enabled: true, apply: false, merge: "branch" } }),
          },
        },
      )
      const result = await buildTaskExecute(deps)(
        "call",
        {
          category: "quick",
          run_in_background: true,
          isolated,
          apply: true,
          merge: "patch",
          tasks: [{ prompt: "First" }, { prompt: "Second", isolated: false, apply: true, merge: "branch" }],
        },
        undefined,
        undefined,
        CTX,
      )
      expect(result.details.status).toBe("running")
      expect(specs).toHaveLength(2)
      if (isolated !== false) expect(specs[0]).toMatchObject({ isolated: true, apply: true, merge: "patch" })
      for (const spec of isolated === false ? specs : specs.slice(1)) {
        expect(spec.isolated).toBe(false)
        expect(spec).not.toHaveProperty("apply")
        expect(spec).not.toHaveProperty("merge")
      }
    },
  )

  test("enabled settings reach the manager spec and call overrides win", () => {
    const deps = makeDeps(createFakeManager({}), {
      omoConfig: { task: OmoTaskSettingsSchema.parse({ isolation: { enabled: true, apply: false, merge: "branch" } }) },
    })
    expect(buildStartSpec({ prompt: "Inspect" }, { category: "quick" }, "parent", deps, "/project")).toMatchObject({
      isolated: true,
      apply: false,
      merge: "branch",
    })
    expect(
      buildStartSpec(
        { prompt: "Inspect", isolated: true, apply: true, merge: "patch" },
        { category: "quick" },
        "parent",
        deps,
        "/project",
      ),
    ).toMatchObject({ isolated: true, apply: true, merge: "patch" })
  })

  test("call row displays isolation beside foreground or background", () => {
    expect(taskCallLines({ isolated: true, run_in_background: true })[0]).toBe("task background isolated")
    expect(taskCallLines({ isolated: false })[0]).toBe("task foreground")
  })
})
