import { afterEach, describe, expect, test } from "bun:test"
import { ModelRegistry, ModelRuntime } from "@code-yeongyu/senpi"

import { cleanupProjects, seedRecord, tempStore } from "../lifecycle/__fixtures__/lifecycle-fakes"
import { buildChildArgs } from "../runners/rpc/spawn"
import type { RpcRunnerSpec } from "../runners/types"
import type { ResolvedModelRecord } from "../state"
import { buildRespawnManagedSpec, nextRungManagedSpec } from "./manager-helpers"
import { resolveResumeContext } from "./parent-registry-context"
import { respawnLaunchFacts } from "./respawn-rpc-spec"
import { createRpcManagedRunner } from "./runner"
import type { ManagedStartSpec } from "./types"

afterEach(cleanupProjects)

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

describe("the reasoning level of the next model in a fallback chain", () => {
  for (const [name, levels, level] of [
    ["a level of its own", { reasoning_effort: "low" }, "low"],
    ["no level", {}, undefined],
  ] as const)
    test(`#given a failed model at high and a next one with ${name} #when the child moves on #then only the next model's level counts`, async () => {
      const next = nextRungManagedSpec(revived({ reasoning: "high", variant: "high" }).spec, model(levels), {
        fallbackModels: [],
      })
      const started = Promise.withResolvers<RpcRunnerSpec>()
      const runner = createRpcManagedRunner({
        start: (spec) => {
          started.resolve(spec)
          return Promise.reject(new Error("only the spec matters here"))
        },
      })

      await expect(runner.start(next)).rejects.toThrow("only the spec matters here")

      expect(processLevel(await started.promise)).toBe(level)
      expect(inProcessLevel(next)).toBe(level)
    })
})
