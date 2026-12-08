import { describe, expect, test } from "bun:test"

import { ModelRegistry, ModelRuntime } from "@code-yeongyu/senpi"

import { RunnerError } from "../runners/in-process/runner-error"
import type { ChildSpec } from "../runners/in-process"
import { createRpcModelAdmission } from "../runners/rpc/model-admission"
import type { RpcRunnerSpec } from "../runners/types"
import { withoutExcludedFallbacks, withoutExcludedSelectors } from "./exclude-fallbacks"
import { createParentRegistrySessionContext, resolveResumeContext } from "./parent-registry-context"
import { createInProcessManagedRunner } from "./runner"
import type { ManagedStartSpec } from "./types"

// omo#10378: task.allowedProviders is enforced fail closed at the last gate of every child launch - an in-process start
// and resume, a process admission - and a persisted fallback chain is cut to the listed providers.

const ALLOWED = ["opencodex"]

function spec(overrides: Partial<ManagedStartSpec> = {}): ManagedStartSpec {
  return {
    taskId: "st_child",
    cwd: "/tmp/project",
    stateDir: "/tmp/project/.omo/task",
    prompt: "work",
    depth: 1,
    parentSessionId: "parent",
    rootSessionId: "parent",
    ...overrides,
  }
}

function registry(): ModelRegistry {
  const live = new ModelRegistry(ModelRuntime.createSync())
  for (const provider of ["opencodex", "opengateway"]) {
    live.registerProvider(provider, {
      name: provider,
      baseUrl: `file://${provider}`,
      apiKey: "mock",
      api: "openai-completions",
      models: [
        {
          id: "deepseek/deepseek-v4-pro",
          name: "DeepSeek",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16_000,
          maxTokens: 4096,
        },
      ],
    })
  }
  return live
}

const refusal = (run: () => unknown): string => {
  try {
    run()
  } catch (error) {
    if (error instanceof RunnerError) return error.message
    throw error
  }
  return ""
}

describe("in-process start and resume", () => {
  const provide = createParentRegistrySessionContext(
    registry,
    () => undefined,
    () => undefined,
    () => ALLOWED,
  )

  test("#given an unlisted provider #when the child starts #then it is refused naming the provider, model and setting", () => {
    const message = refusal(() => provide(spec({ model: "opengateway/deepseek/deepseek-v4-pro:high" })))
    expect(message).toContain('"opengateway"')
    expect(message).toContain("opengateway/deepseek/deepseek-v4-pro")
    expect(message).toContain("task.allowedProviders")
  })

  test("#given no model at all #when the child starts #then it is refused: the settings default is no proven route", () => {
    expect(refusal(() => provide(spec()))).toContain("task.allowedProviders")
  })

  test("#given a listed provider #when the child starts #then it runs; with no allowlist nothing changes", () => {
    expect(() => provide(spec({ model: "opencodex/deepseek/deepseek-v4-pro" }))).not.toThrow()
    expect(() =>
      createParentRegistrySessionContext(registry)(spec({ model: "opengateway/deepseek/deepseek-v4-pro" })),
    ).not.toThrow()
  })

  test("#given a resumed child persisted on an unlisted provider #when resumed #then it is refused", () => {
    const resumed = spec({
      resolvedModel: {
        source: "category",
        provider: "opengateway",
        model_id: "deepseek/deepseek-v4-pro",
        display: "opengateway/deepseek/deepseek-v4-pro",
      },
    })
    const refused = resolveResumeContext(registry, resumed, undefined, ALLOWED)
    expect(refused.ok ? "" : refused.reason).toContain("task.allowedProviders")
    expect(resolveResumeContext(registry, resumed).ok).toBe(true)
  })
})

describe("fallback chains", () => {
  test("#given a persisted chain naming an unlisted provider #when started or resumed #then it never reaches the child", async () => {
    const seen: ChildSpec[] = []
    const stopped = new Error("stop before the session opens")
    const capture = (child: ChildSpec) => {
      seen.push(child)
      return Promise.reject(stopped)
    }
    const runner = withoutExcludedFallbacks(
      createInProcessManagedRunner({ start: capture, resume: capture }),
      undefined,
      () => ALLOWED,
    )
    const persisted = spec({
      model: "opencodex/deepseek/deepseek-v4-pro",
      fallbackModels: [
        { source: "category", provider: "opengateway", model_id: "deepseek/deepseek-v4-pro", display: "x" },
        { source: "category", provider: "opencodex", model_id: "glm-5.3", display: "y" },
      ],
    })
    await expect(runner.start(persisted)).rejects.toBe(stopped)
    await expect(runner.resume?.(persisted, "/tmp/session.jsonl")).rejects.toBe(stopped)
    for (const child of seen) expect(child.fallbackModels?.map((model) => model.provider)).toEqual(["opencodex"])
  })

  test("#given a process child's selector chain #when filtered #then only listed providers remain", () => {
    expect(
      withoutExcludedSelectors(
        ["opengateway/deepseek/deepseek-v4-pro:high", "opencodex/glm-5.3", "deepseek-v4"],
        undefined,
        ALLOWED,
      ),
    ).toEqual(["opencodex/glm-5.3"])
  })
})

describe("process admission", () => {
  const rpcSpec = (model?: string): RpcRunnerSpec => ({
    task_id: "st_child",
    cwd: "/tmp/project",
    state_dir: "/tmp/state",
    prompt: "",
    ...(model === undefined ? {} : { model }),
  })
  const neverProbed = () => Promise.reject(new Error("an unlisted provider must be refused before any probe"))

  test("#given an unlisted provider or no model #when admitted #then it is refused before any probe", async () => {
    const admit = createRpcModelAdmission({
      allowedProviders: () => ALLOWED,
      probe: neverProbed,
    })
    await expect(admit(rpcSpec("opengateway/deepseek/deepseek-v4-pro:high"))).rejects.toMatchObject({
      failure: { kind: "model_unavailable" },
    })
    await expect(admit(rpcSpec())).rejects.toMatchObject({ failure: { kind: "model_unavailable" } })
  })

  test("#given no allowlist and no model #when admitted #then it passes as today", async () => {
    await expect(createRpcModelAdmission({ probe: neverProbed })(rpcSpec())).resolves.toBeUndefined()
  })
})
