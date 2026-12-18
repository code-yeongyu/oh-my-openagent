import { describe, expect, test } from "bun:test"

import { BUILTIN_AGENTS } from "./builtin"
import { mapOmoConfigAgents } from "./omo-config-agents"
import { resolveAgent } from "./resolve-agent"
import type { AgentDefinition } from "./types"

type FakeModel = {
  readonly provider: string
  readonly id: string
}

type FakeRegistry = {
  readonly getAvailable: () => readonly FakeModel[]
  readonly find: (provider: string, modelId: string) => FakeModel | undefined
}

function model(provider: string, id: string): FakeModel {
  return { provider, id }
}

function registry(models: readonly FakeModel[]): FakeRegistry {
  return {
    getAvailable: () => models,
    find: (provider, modelId) =>
      models.find((candidate) => candidate.provider === provider && candidate.id === modelId),
  }
}

// The live senpi registry shape: find() answers from the whole catalog while getAvailable() is
// filtered to providers this machine actually has credentials for.
function catalogRegistry(available: readonly FakeModel[], catalog: readonly FakeModel[]): FakeRegistry {
  return {
    getAvailable: () => available,
    find: (provider, modelId) =>
      catalog.find((candidate) => candidate.provider === provider && candidate.id === modelId),
  }
}

function roster(...definitions: readonly AgentDefinition[]): Readonly<Record<string, AgentDefinition>> {
  return Object.fromEntries(definitions.map((definition) => [definition.name, definition]))
}

function expectResolved(
  result: ReturnType<typeof resolveAgent>,
): Extract<typeof result, { readonly kind: "resolved" }> {
  if (result.kind !== "resolved") throw new Error(`Expected resolved agent, got ${result.kind}`)
  return result
}

describe("resolveAgent", () => {
  test("#given an agent with disallowedTools #when resolved #then the denylist rides the persona as toolDenylist", () => {
    // given
    const agents = roster({
      name: "explore",
      prompt: "Inspect the codebase",
      disallowedTools: ["bash", "write"],
    })
    const models = registry([model("openai", "gpt-6-luna-fast")])

    // when
    const result = expectResolved(resolveAgent("explore", agents, models))

    // then
    expect(result.toolDenylist).toEqual(["bash", "write"])
  })

  test("#given an agent without disallowedTools #when resolved #then no denylist is forced onto the persona", () => {
    // given
    const agents = roster({ name: "explore", prompt: "Inspect the codebase" })
    const models = registry([model("openai", "gpt-6-luna-fast")])

    // when
    const result = expectResolved(resolveAgent("explore", agents, models))

    // then
    expect(result.toolDenylist).toBeUndefined()
  })

  test("#given an agent fallback chain and matching live model #when resolved #then it returns agent metadata and persona", () => {
    // given
    const agents = roster({
      name: "explore",
      prompt: "Inspect the codebase",
      executionMode: "in-process",
    })
    const models = registry([model("openai", "gpt-6-luna-fast")])

    // when
    const result = expectResolved(resolveAgent("explore", agents, models))

    // then
    expect(result.model).toBe("openai/gpt-6-luna-fast")
    expect(result.resolved_model).toEqual({
      source: "agent",
      provider: "openai",
      model_id: "gpt-6-luna-fast",
      display: "openai/gpt-6-luna-fast",
      variant: "low",
      reasoning: "low",
    })
    expect(result.agentType).toBe("explore")
    expect(result.instructions).toBe("Inspect the codebase")
    expect(result.agentExecutionMode).toBe("in-process")
  })

  test("#given a mapped omo config prompt_append #when the agent resolves #then the append lands in the persona instructions", () => {
    // given
    const agents = mapOmoConfigAgents({
      agents: {
        explore: {
          prompt: "Inspect the codebase",
          prompt_append: "Prefer the smallest correct change.",
        },
      },
    })
    const models = registry([model("openai", "gpt-6-luna-fast")])

    // when
    const result = expectResolved(resolveAgent("explore", agents, models))

    // then
    expect(result.instructions).toBe("Inspect the codebase\nPrefer the smallest correct change.")
  })

  test("#given a mapped omo config prompt_append without a prompt #when the agent resolves #then there is nothing to append to and no instructions are forced", () => {
    // given
    const agents = mapOmoConfigAgents({
      agents: { explore: { prompt_append: "Prefer the smallest correct change." } },
    })
    const models = registry([model("openai", "gpt-6-luna-fast")])

    // when
    const result = expectResolved(resolveAgent("explore", agents, models))

    // then
    expect(result.instructions).toBeUndefined()
  })

  test("#given def.model and def.models are both available #when resolved #then def.model wins", () => {
    // given
    const agents = roster({
      name: "custom",
      model: "local/primary",
      models: ["openai/secondary"],
    })
    const models = registry([model("local", "primary"), model("openai", "secondary")])

    // when
    const result = expectResolved(resolveAgent("custom", agents, models))

    // then
    expect(result.model).toBe("local/primary")
  })

  test("#given configured runtime fallback preserves requested and resolved models #when an agent resolves #then the ordered runtime chain is retained", () => {
    // given
    const agents = roster({
      name: "custom",
      model: "local/primary",
      models: ["openai/secondary", "google/tertiary"],
    })
    const models = registry([model("openai", "secondary"), model("google", "tertiary")])

    // when
    const result = expectResolved(resolveAgent("custom", agents, models))

    // then
    expect(result.model).toBe("openai/secondary")
    expect(result).toMatchObject({
      requested_model: {
        source: "agent",
        provider: "local",
        model_id: "primary",
        display: "local/primary",
      },
      fallback_models: [
        {
          source: "agent",
          provider: "google",
          model_id: "tertiary",
          display: "google/tertiary",
        },
      ],
    })
  })

  test("#given an unavailable primary and ordered def.models #when resolved #then the first available model wins", () => {
    // given
    const agents = roster({
      name: "custom",
      model: "local/missing",
      models: ["openai/first", "openai/second"],
    })
    const models = registry([model("openai", "first"), model("openai", "second")])

    // when
    const result = expectResolved(resolveAgent("custom", agents, models))

    // then
    expect(result.model).toBe("openai/first")
  })

  test("#given def.models entries the machine has no credentials for #when resolved #then resolution falls through to the first available entry", () => {
    // given
    const agents = roster({
      name: "custom",
      model: "keyless/primary",
      models: ["keyless/secondary", "openai/available"],
    })
    const models = catalogRegistry(
      [model("openai", "available")],
      [model("keyless", "primary"), model("keyless", "secondary"), model("openai", "available")],
    )

    // when
    const result = expectResolved(resolveAgent("custom", agents, models))

    // then
    expect(result.model).toBe("openai/available")
  })

  test("#given every configured model is keyless #when resolved #then the builtin fallback chain still resolves an available model", () => {
    // given
    const agents = roster({ name: "explore", models: ["anthropic/claude-haiku-4-5"] })
    const models = catalogRegistry(
      [model("openai", "gpt-6-luna-fast")],
      [model("anthropic", "claude-haiku-4-5"), model("openai", "gpt-6-luna-fast")],
    )

    // when
    const result = expectResolved(resolveAgent("explore", agents, models))

    // then
    expect(result.model).toBe("openai/gpt-6-luna-fast")
  })

  test("#given a disabled agent #when resolved #then it is hidden as not_found", () => {
    // given
    const agents = roster({ name: "explore", disable: true }, { name: "momus", model: "openai/momus" })

    // when
    const result = resolveAgent("explore", agents, registry([]))

    // then
    expect(result).toEqual({ kind: "not_found", agent: "explore", availableAgents: ["momus"] })
  })

  test("#given an unknown agent name #when resolved #then it returns the active sorted roster", () => {
    // given
    const agents = roster({ name: "momus", model: "openai/momus" }, { name: "explore", model: "openai/explore" })

    // when
    const result = resolveAgent("missing", agents, registry([]))

    // then
    expect(result).toEqual({
      kind: "not_found",
      agent: "missing",
      availableAgents: ["explore", "momus"],
    })
  })

  test("#given no registry model matches #when resolved #then it returns model_unavailable without throwing", () => {
    // given
    const agents = roster({ name: "custom", model: "local/missing" })

    // when
    const result = resolveAgent("custom", agents, registry([]))

    // then
    expect(result).toEqual({
      kind: "model_unavailable",
      agent: "custom",
      attemptedModel: "local/missing",
      availableAgents: ["custom"],
    })
  })

  test("#given curated tool rules #when resolved #then explicit denies become child exclusions while librarian keeps x_search", () => {
    const explore = expectResolved(
      resolveAgent(
        "explore",
        roster({
          name: "explore",
          tools: [
            { pattern: "read", allow: true },
            { pattern: "x_search", allow: false },
          ],
        }),
        undefined,
        { modelOverride: "openai/explicit" },
      ),
    )
    const librarian = expectResolved(
      resolveAgent(
        "librarian",
        roster({
          name: "librarian",
          tools: [
            { pattern: "read", allow: true },
            { pattern: "x_search", allow: true },
          ],
        }),
        undefined,
        { modelOverride: "openai/explicit" },
      ),
    )

    expect(explore.toolAllowlist).toEqual(["read"])
    expect(explore.toolDenylist).toEqual(["x_search"])
    expect(librarian.toolAllowlist).toEqual(["read", "x_search"])
    expect(librarian.toolDenylist).toBeUndefined()
  })

  test("#given a model override without a registry #when resolved #then it returns persona fields and filters the tool allowlist", () => {
    // given
    const agents = roster({
      name: "plan-reviewer",
      prompt: "Advise only",
      executionMode: "in-process",
      allowedSubagents: ["explore"],
      maxDepth: 2,
      tools: [
        { pattern: "read", allow: true },
        { pattern: "grep", allow: false },
        { pattern: "lsp_*", allow: true },
        { pattern: "bash git status", allow: true },
        { pattern: "lsp_diagnostics", allow: true },
      ],
    })

    // when
    const result = expectResolved(
      resolveAgent("plan-reviewer", agents, undefined, { modelOverride: "openai/explicit" }),
    )

    // then
    expect(result.model).toBe("openai/explicit")
    expect(result.resolved_model).toBeUndefined()
    expect(result.instructions).toBe("Advise only")
    expect(result.toolAllowlist).toEqual(["read", "lsp_diagnostics"])
    expect(result.agentExecutionMode).toBe("in-process")
    expect(result.allowedSubagents).toEqual(["explore"])
    expect(result.maxDepth).toBe(2)
  })
})

describe("resolveAgent curated explore/librarian chain", () => {
  // Every model any past or present explore/librarian rung named is served, so the winner and the
  // runtime fallback list prove chain order and rung membership rather than availability.
  const everyRungModel = registry([
    model("kimi-coding", "kimi-for-coding-highspeed"),
    model("chatgpt-subscription", "gpt-6-luna-fast"),
    model("deepseek", "deepseek-v4-flash"),
    model("deepseek", "deepseek-flash"),
    model("vertex-garden", "deepseek-ai/deepseek-v4.1-flash-maas"),
    model("opencode-go", "qwen3.7-plus"),
    model("opencode-go", "minimax-m3"),
    model("minimax-coding-plan", "MiniMax-M3"),
    model("opencode-go", "minimax-m2.7"),
    model("anthropic-subscription", "claude-haiku-5-5"),
    model("chatgpt-subscription", "gpt-5.4-nano"),
  ])

  for (const agent of ["explore", "librarian"] as const) {
    test(`#given every rung model is available #when ${agent} resolves #then it runs Kimi HighSpeed, Luna Fast, Haiku 5.5 medium, DeepSeek V4.1 Flash, the Vertex Garden Flash lane, Qwen 3.7 Plus, then M2.7`, () => {
      // when
      const result = expectResolved(resolveAgent(agent, BUILTIN_AGENTS, everyRungModel))

      // then
      expect(result.model).toBe("kimi-coding/kimi-for-coding-highspeed")
      expect(result.fallback_models?.map((record) => record.display)).toEqual([
        "chatgpt-subscription/gpt-6-luna-fast",
        "anthropic-subscription/claude-haiku-5-5",
        "deepseek/deepseek-flash",
        "vertex-garden/deepseek-ai/deepseek-v4.1-flash-maas",
        "opencode-go/qwen3.7-plus",
        "opencode-go/minimax-m2.7",
      ])
      expect(result.fallback_models?.[1]?.variant).toBe("medium")
      expect(result.fallback_models?.[3]?.variant).toBe("medium")
    })
  }
})

describe("resolveAgent retired curated ids", () => {
  test("#given a retired curated id #when resolved #then it is not_found and never lands on the canonical agent", () => {
    // given
    const agents = roster(
      { name: "plan-reviewer", prompt: "Advise only" },
      { name: "plan-consultant", prompt: "Consult only" },
    )

    // when
    const momus = resolveAgent("momus", agents, undefined, { modelOverride: "openai/explicit" })
    const metis = resolveAgent("metis", agents, undefined, { modelOverride: "openai/explicit" })

    // then
    expect(momus).toEqual({
      kind: "not_found",
      agent: "momus",
      availableAgents: ["plan-consultant", "plan-reviewer"],
    })
    expect(metis).toEqual({
      kind: "not_found",
      agent: "metis",
      availableAgents: ["plan-consultant", "plan-reviewer"],
    })
  })

  test("#given the canonical id #when resolved #then the result names the canonical id", () => {
    // given
    const agents = roster({ name: "plan-reviewer", prompt: "Advise only" })

    // when
    const result = resolveAgent("plan-reviewer", agents, undefined, { modelOverride: "openai/explicit" })

    // then
    expect(result.kind).toBe("resolved")
    if (result.kind !== "resolved") throw new Error("expected resolved")
    expect(result.agent).toBe("plan-reviewer")
  })

  test("#given an unknown id #when resolved #then it stays unknown and untouched", () => {
    // given
    const agents = roster({ name: "plan-reviewer", prompt: "Advise only" })

    // when
    const result = resolveAgent("missing", agents, undefined, { modelOverride: "openai/explicit" })

    // then
    expect(result).toEqual({ kind: "not_found", agent: "missing", availableAgents: ["plan-reviewer"] })
  })
})
