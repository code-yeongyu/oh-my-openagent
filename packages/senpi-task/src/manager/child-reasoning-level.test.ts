import { afterEach, describe, expect, test } from "bun:test"
import { ModelRegistry, ModelRuntime } from "@code-yeongyu/senpi"

import { cleanupProjects, seedRecord, tempStore } from "../lifecycle/__fixtures__/lifecycle-fakes"
import { RunnerError } from "../runners/in-process"
import { buildChildArgs } from "../runners/rpc/spawn"
import type { RpcRunnerSpec } from "../runners/types"
import type { ResolvedModelRecord } from "../state"
import { readResolvedReasoning } from "../state/resolved-reasoning"
import { FakeRunner, baseSpec, makeManager, cleanupProjects as cleanupManagers } from "./__fixtures__/manager-fakes"
import { buildRespawnManagedSpec } from "./manager-helpers"
import { resolveResumeContext } from "./parent-registry-context"
import { respawnLaunchFacts } from "./respawn-rpc-spec"
import type { ManagedStartSpec } from "./types"

afterEach(() => {
  cleanupProjects()
  cleanupManagers()
})

type Levels = Pick<ResolvedModelRecord, "reasoning" | "reasoning_effort" | "variant">

const model = (levels: Levels): ResolvedModelRecord => ({
  source: "category",
  provider: "omo-mock",
  model_id: "mock-1",
  display: "omo-mock/mock-1",
  ...levels,
})

function registry(): ModelRegistry {
  const created = new ModelRegistry(ModelRuntime.createSync())
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  created.registerProvider("omo-mock", {
    name: "omo mock provider",
    baseUrl: "file://mock-provider",
    apiKey: "mock",
    api: "openai-completions",
    models: [
      { id: "mock-1", name: "Mock 1", reasoning: true, input: ["text"], cost, contextWindow: 16_000, maxTokens: 4096 },
    ],
  })
  return created
}

/** The level a child inside this process is created with. */
function inProcessLevel(spec: ManagedStartSpec): string | undefined {
  const resolved = resolveResumeContext(registry, spec)
  if (!resolved.ok) throw new Error(resolved.reason)
  return resolved.context.thinkingLevel
}

/** The level a child in a process of its own is started with. */
function processLevel(spec: RpcRunnerSpec): string | undefined {
  const args = buildChildArgs(spec)
  return args.includes("--thinking") ? args[args.indexOf("--thinking") + 1] : undefined
}

function revived(levels: Levels) {
  const store = tempStore()
  const spawn_spec = { version: 1, cwd: "/project", prompt: "work" } as const
  const record = { ...seedRecord(store, { task_id: "st_00000001", spawn_spec }), resolved_model: model(levels) }
  const rebuilt = buildRespawnManagedSpec(record, store.stateDir)
  if (!rebuilt.ok) throw new Error(rebuilt.reason)
  const place = { task_id: record.task_id, cwd: "/project", state_dir: store.stateDir, prompt: "work" }
  return { spec: rebuilt.spec, rpc: { ...place, ...respawnLaunchFacts(record, rebuilt, undefined) } }
}

describe("the reasoning level of a revived child", () => {
  for (const [name, levels, level] of [
    ["reasoning_effort over variant", { reasoning_effort: "high", variant: "medium" }, "high"],
    ["reasoning over both", { reasoning: "xhigh", reasoning_effort: "high", variant: "medium" }, "xhigh"],
    ["reasoning alone", { reasoning: "high" }, "high"],
    ["variant alone", { variant: "high" }, "high"],
    ["no level", {}, undefined],
  ] as const) {
    test(`#given a record with ${name} #when the child is rebuilt inside this process #then it keeps its level`, () => {
      expect(inProcessLevel(revived(levels).spec)).toBe(level)
    })
    test(`#given a record with ${name} #when the child is rebuilt in its own process #then it keeps its level`, () => {
      expect(processLevel(revived(levels).rpc)).toBe(level)
    })
  }
})

describe("the reasoning level after a hop to the next model of the chain", () => {
  const hop = (levels: Levels) => {
    const next = { ...model(levels), model_id: "mock-2", display: "omo-mock/mock-2" }
    const first = model({ reasoning: "high" })
    const plan = {
      model: first.display,
      resolved_model: first,
      variant: "high",
      fallback_models: [next],
      category: "quick",
    }
    return { next, planner: () => ({ kind: "resolved", plan }) as const }
  }
  const start = async (levels: Levels, inProcess: FakeRunner) => {
    const { next, planner } = hop(levels)
    const { manager, store } = makeManager({ planner, inProcess })
    const started = await manager.start(baseSpec({ execution_mode: "in-process" }))
    if (started.kind !== "started") throw new Error(started.kind)
    const id = started.task_id
    const recorded = () => {
      const resolved = store.load(id)?.resolved_model
      return { model: resolved?.model_id, level: resolved === undefined ? undefined : readResolvedReasoning(resolved) }
    }
    /** The level the next `task_send` would bring the child back at. */
    const rebuilt = () => {
      const record = store.load(id)
      const spec = record === null ? undefined : buildRespawnManagedSpec(record, store.stateDir)
      return spec?.ok ? inProcessLevel(spec.spec) : "not rebuilt"
    }
    return { manager, id, next, recorded, rebuilt }
  }

  for (const [name, levels, level] of [
    ["a level of its own", { reasoning_effort: "low" }, "low"],
    ["no level", {}, "high"],
  ] as const) {
    test(`#given the first model is refused and the next one has ${name} #when the task starts #then child and record agree on ${level}`, async () => {
      class RefusingRunner extends FakeRunner {
        override start(spec: ManagedStartSpec) {
          if (spec.model === "omo-mock/mock-2") return super.start(spec)
          throw new RunnerError({ kind: "model_unavailable", reason: "model_not_in_child_profile", message: "refused" })
        }
      }
      const runner = new RefusingRunner()
      const { recorded } = await start(levels, runner)
      expect(runner.startedSpecs.map((spec) => spec.reasoning ?? spec.variant)).toEqual([level])
      expect(recorded()).toEqual({ model: "mock-2", level })
    })

    test(`#given the first model fails and the next one has ${name} #when the task moves on #then child and record agree on ${level}`, async () => {
      const second = Promise.withResolvers<ManagedStartSpec>()
      class WatchedRunner extends FakeRunner {
        override start(spec: ManagedStartSpec) {
          const handle = super.start(spec)
          if (spec.model === "omo-mock/mock-2") second.resolve(spec)
          return handle
        }
      }
      const runner = new WatchedRunner()
      const { id, recorded } = await start(levels, runner)
      runner.handles
        .get(id)
        ?.settle({ status: "error", failure: { kind: "child-turn-failed", message: "provider capacity exhausted" } })
      const spec = await second.promise
      expect(spec.reasoning ?? spec.variant).toBe(level)
      expect(recorded()).toEqual({ model: "mock-2", level })
    })

    test(`#given the next model has ${name} #when the child moves on by itself and back #then the record names the level of each`, async () => {
      const runner = new FakeRunner()
      const { id, recorded } = await start(levels, runner)
      const child = runner.handles.get(id)
      // The engine names the models of a hop without their levels.
      const applied = { type: "retry_fallback_applied", from: "omo-mock/mock-1", to: "omo-mock/mock-2" }
      child?.emit(applied)
      expect(recorded()).toEqual({ model: "mock-2", level })
      const reverted = { type: "retry_fallback_reverted", from: "omo-mock/mock-2", to: "omo-mock/mock-1" }
      child?.emit(reverted)
      expect(recorded()).toEqual({ model: "mock-1", level: "high" })
    })
  }

  // The engine names the model and level in force first, then the hop without a level.
  const changed = (source: string, modelId: string, thinkingLevel?: string) => ({
    type: "model_changed",
    source,
    model: { provider: "omo-mock", id: modelId },
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  })
  const hopped = (type: string, modelId: string) => ({ type, to: `omo-mock/${modelId}` })

  test("#given the engine lowers the level for the next model #when the child moves on by itself and back #then the record names what it runs at", async () => {
    const runner = new FakeRunner()
    const { id, recorded, rebuilt } = await start({}, runner)
    const child = runner.handles.get(id)
    child?.emit(changed("fallback", "mock-2", "medium"))
    child?.emit(hopped("retry_fallback_applied", "mock-2"))
    expect(recorded()).toEqual({ model: "mock-2", level: "medium" })
    child?.emit(changed("fallback", "mock-1", "low"))
    child?.emit(hopped("retry_fallback_applied", "mock-1"))
    expect(recorded()).toEqual({ model: "mock-1", level: "low" })
    expect(rebuilt()).toBe("low")
    child?.emit(changed("fallback-revert", "mock-1", "high"))
    child?.emit(hopped("retry_fallback_reverted", "mock-1"))
    expect(recorded()).toEqual({ model: "mock-1", level: "high" })
  })

  for (const [name, before] of [
    ["another model", changed("set", "mock-3", "minimal")],
    ["the next model without its level", changed("fallback", "mock-2")],
  ] as const)
    test(`#given the engine last named ${name} #when the child moves on by itself #then the record takes the chain's level`, async () => {
      const runner = new FakeRunner()
      const { id, recorded } = await start({ reasoning_effort: "low" }, runner)
      const child = runner.handles.get(id)
      child?.emit(before)
      child?.emit(hopped("retry_fallback_applied", "mock-2"))
      expect(recorded()).toEqual({ model: "mock-2", level: "low" })
    })
})
