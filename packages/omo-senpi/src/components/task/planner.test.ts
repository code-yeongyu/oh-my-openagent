import { describe, expect, test } from "bun:test"

import { BUILTIN_AGENTS, type SenpiModelPort } from "@oh-my-opencode/senpi-task"

import { createTaskChildPlanner, type TaskModelRegistry } from "./planner"

type FakeModel = SenpiModelPort & { readonly name?: string }

function model(provider: string, id: string, name?: string): FakeModel {
  return { provider, id, ...(name === undefined ? {} : { name }) }
}

function registry(models: readonly FakeModel[]): TaskModelRegistry {
  return {
    getAvailable: () => models,
    find: (provider, modelId) =>
      models.find((candidate) => candidate.provider === provider && candidate.id === modelId),
  }
}

function expectResolved(
  plan: ReturnType<ReturnType<typeof createTaskChildPlanner>>,
): Extract<typeof plan, { readonly kind: "resolved" }> {
  if (plan.kind !== "resolved") {
    throw new Error(`Expected resolved plan, got ${plan.kind}`)
  }
  return plan
}

describe("createTaskChildPlanner", () => {
  test("#given one opted-out agent #when planning named agents and unrelated routes #then only the opt-out reaches the child plan", () => {
    const selected = "openai/gpt-5.5"
    const plan = createTaskChildPlanner(
      { categories: { quick: { model: selected } } },
      {
        optedOut: { name: "optedOut", model: selected, rules: false },
        optedIn: { name: "optedIn", model: selected, rules: true },
        unspecified: { name: "unspecified", model: selected },
      },
      () => registry([model("openai", "gpt-5.5")]),
    )
    const spec = { prompt: "Review.", parent_session_id: "parent-1", depth: 0 }

    expect(expectResolved(plan({ ...spec, subagent_type: "optedOut" })).plan).toHaveProperty("rules", false)
    expect(expectResolved(plan({ ...spec, subagent_type: "optedOut", model: selected })).plan).toHaveProperty(
      "rules",
      false,
    )
    for (const route of [
      { subagent_type: "optedIn" },
      { subagent_type: "unspecified" },
      { category: "quick" },
      { model: selected },
    ]) {
      expect(expectResolved(plan({ ...spec, ...route })).plan).not.toHaveProperty("rules")
    }
  })

  test("#given a category with model metadata #when planned #then resolved_model preserves display, variant, and reasoning effort", () => {
    // given
    const planner = createTaskChildPlanner(
      {
        categories: {
          deep: {
            model: "google/gemini-3.1-pro",
            variant: "high",
            reasoningEffort: "xhigh",
          },
        },
      },
      {},
      () => registry([model("google", "gemini-3.1-pro", "Gemini 3.1 Pro")]),
    )

    // when
    const result = planner({
      prompt: "Find the hard bug.",
      parent_session_id: "parent-1",
      depth: 0,
      category: "deep",
    })

    // then
    const resolved = expectResolved(result)
    expect(resolved.plan.model).toBe("google/gemini-3.1-pro")
    expect(resolved.plan.resolved_model).toEqual({
      source: "category",
      provider: "google",
      model_id: "gemini-3.1-pro",
      display: "Gemini 3.1 Pro",
      variant: "high",
      reasoning_effort: "xhigh",
    })
  })

  test("#given visual-engineering falls back to a variant-bearing model #when planned #then resolved_model keeps fallback variant metadata", () => {
    // given
    const planner = createTaskChildPlanner({}, {}, () =>
      registry([model("anthropic", "claude-fable-5-1"), model("google", "gemini-3.1-pro")]),
    )

    // when
    const result = planner({
      prompt: "Think hard.",
      parent_session_id: "parent-1",
      depth: 0,
      category: "visual-engineering",
    })

    // then
    const resolved = expectResolved(result)
    expect(resolved.plan.resolved_model).toMatchObject({
      source: "category",
      provider: "anthropic",
      model_id: "claude-fable-5-1",
      display: "anthropic/claude-fable-5-1",
      variant: "max",
    })
  })

  test("#given an explicit provider model #when planned #then the pin resolves against the registry and the metadata invents no variant or reasoning effort", () => {
    // given
    const planner = createTaskChildPlanner(
      {
        categories: {
          ultrabrain: {
            model: "google/gemini-3.1-pro",
            variant: "high",
            reasoningEffort: "xhigh",
          },
        },
      },
      {},
      () => registry([model("openai", "gpt-5.5")]),
    )

    // when
    const result = planner({
      prompt: "Use this model directly.",
      parent_session_id: "parent-1",
      depth: 0,
      model: "openai/gpt-5.5",
    })

    // then
    const resolved = expectResolved(result)
    expect(resolved.plan).toEqual({
      model: "openai/gpt-5.5",
      resolved_model: {
        source: "explicit",
        provider: "openai",
        model_id: "gpt-5.5",
        display: "openai/gpt-5.5",
      },
    })
  })

  test("#given an explicit provider model the registry does not serve #when planned #then it fails closed naming the pin (#9722)", () => {
    // given
    const planner = createTaskChildPlanner({}, {}, () => registry([model("anthropic", "")]))

    // when
    const result = planner({
      prompt: "Use this model directly.",
      parent_session_id: "parent-1",
      depth: 0,
      model: "openai/gpt-5.5",
    })

    // then
    expect(result.kind).toBe("error")
    if (result.kind === "error") {
      expect(result.error.code).toBe("model_unavailable")
      expect(result.error.message).toContain("openai/gpt-5.5")
    }
  })

  test("#given an explicit provider model with a thinking level #when planned #then the level becomes the variant and the model is canonical (#9722)", () => {
    // given
    const planner = createTaskChildPlanner({}, {}, () => registry([model("openai", "gpt-5.5")]))

    // when
    const result = planner({
      prompt: "Use this model directly.",
      parent_session_id: "parent-1",
      depth: 0,
      model: "openai/gpt-5.5:medium",
    })

    // then
    const resolved = expectResolved(result)
    expect(resolved.plan).toEqual({
      model: "openai/gpt-5.5",
      variant: "medium",
      resolved_model: {
        source: "explicit",
        provider: "openai",
        model_id: "gpt-5.5",
        display: "openai/gpt-5.5:medium",
        reasoning: "medium",
      },
    })
  })

  test("#given a malformed explicit model #when planned #then it is a typed invalid_target (#9722)", () => {
    // given
    const planner = createTaskChildPlanner({}, {}, () => registry([model("anthropic", "")]))

    // when
    const result = planner({
      prompt: "Use this model directly.",
      parent_session_id: "parent-1",
      depth: 0,
      model: "anthropic/:medium",
    })

    // then
    expect(result.kind).toBe("error")
    if (result.kind === "error") {
      expect(result.error.code).toBe("invalid_target")
    }
  })

  test("#given subagent_type naming a builtin agent #when planned against a registry serving its chain #then the plan carries the agent persona and an agent-sourced model", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () => registry([model("openai", "gpt-6-luna-fast")]))

    // when
    const result = planner({
      prompt: "Find the auth flow.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "explore",
    })

    // then
    const resolved = expectResolved(result)
    expect(resolved.plan.model).toBe("openai/gpt-6-luna-fast")
    expect(resolved.plan.resolved_model).toEqual({
      source: "agent",
      provider: "openai",
      model_id: "gpt-6-luna-fast",
      display: "openai/gpt-6-luna-fast",
      variant: "low",
      reasoning: "low",
    })
    expect(resolved.plan.agentType).toBe("explore")
    expect(resolved.plan.instructions).toBe(BUILTIN_AGENTS.explore?.prompt)
    expect(resolved.plan.toolAllowlist).toEqual([
      "read",
      "find",
      "grep",
      "ls",
      "bash",
      "x_search",
      "web_search",
      "webfetch",
      "web_fetch",
      "mcp_context7_resolve-library-id",
      "mcp_context7_query-docs",
      "lsp_diagnostics",
      "lsp_goto_definition",
      "lsp_find_references",
      "lsp_symbols",
    ])
    expect(resolved.plan.agentExecutionMode).toBe("in-process")
  })

  test("#given an explicit model with subagent_type and no registry #when planned #then it fails closed as model_unavailable instead of keeping the pin verbatim (#9722)", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () => undefined)

    // when
    const result = planner({
      prompt: "Review this design.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "plan-reviewer",
      model: "openai/gpt-5.5",
    })

    // then
    expect(result.kind).toBe("error")
    if (result.kind === "error") {
      expect(result.error.code).toBe("model_unavailable")
    }
  })

  test("#given an explicit model with subagent_type against a serving registry #when planned #then the agent persona is kept and the canonical pin is used (#9722)", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () => registry([model("openai", "gpt-5.5")]))

    // when
    const result = planner({
      prompt: "Review this design.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "plan-reviewer",
      model: "openai/gpt-5.5:medium",
    })

    // then
    const resolved = expectResolved(result)
    expect(resolved.plan.model).toBe("openai/gpt-5.5")
    expect(resolved.plan.variant).toBe("medium")
    expect(resolved.plan.resolved_model).toEqual({
      source: "explicit",
      provider: "openai",
      model_id: "gpt-5.5",
      display: "openai/gpt-5.5:medium",
      reasoning: "medium",
    })
    expect(resolved.plan.agentType).toBe("plan-reviewer")
    expect(resolved.plan.instructions).toBeDefined()
    expect(resolved.plan.toolAllowlist).toHaveLength(9)
    expect(resolved.plan.agentExecutionMode).toBe("in-process")
  })

  test("#given subagent_type naming a builtin agent with no registry #when planned #then it fails closed with the registry-unavailable error", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () => undefined)

    // when
    const result = planner({
      prompt: "Find the auth flow.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "explore",
    })

    // then
    expect(result).toEqual({
      kind: "error",
      error: {
        code: "model_unavailable",
        message: "No senpi model registry is available yet to resolve a task model.",
      },
    })
  })

  test("#given subagent_type naming a category rather than an agent #when planned #then it is a typed error instead of a silent category model", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () => registry([model("anthropic", "claude-fable-5-1")]))

    // when
    const result = planner({
      prompt: "Think hard.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "visual-engineering",
    })

    // then
    if (result.kind !== "error") throw new Error(`Expected error resolution, got ${result.kind}`)
    expect(result.error.code).toBe("unknown_target")
    expect(result.error.message).toContain('"visual-engineering"')
    expect(result.error.message).toContain("is a category")
    expect(result.error.message).toContain('category="visual-engineering"')
    expect(result.error.availableAgents).toContain("explore")
  })

  test("#given subagent_type naming the architect category #when planned #then no cross-family category model is handed back", () => {
    // given
    const planner = createTaskChildPlanner(
      { categories: { architect: { model: "anthropic/claude-fable-5-1" } } },
      BUILTIN_AGENTS,
      () => registry([model("anthropic", "claude-fable-5-1"), model("openai", "gpt-6-luna-fast")]),
    )

    // when
    const result = planner({
      prompt: "Consult on the design.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "architect",
    })

    // then
    if (result.kind !== "error") throw new Error(`Expected error resolution, got ${result.kind}`)
    expect(result.error.code).toBe("unknown_target")
    expect(result.error.message).toContain('category="architect"')
  })

  test("#given an unknown subagent_type carrying an explicit model #when planned #then the unknown agent name is still a typed error", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () => undefined)

    // when
    const result = planner({
      prompt: "Do something.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "code-reviewer",
      model: "openai/gpt-5.5",
    })

    // then
    if (result.kind !== "error") throw new Error(`Expected error resolution, got ${result.kind}`)
    expect(result.error.code).toBe("unknown_target")
    expect(result.error.message).toContain('"code-reviewer"')
  })

  test("#given a spec with no category, subagent_type or model #when planned #then it stays a typed invalid_target rejection", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () => registry([model("anthropic", "claude-fable-5-1")]))

    // when
    const result = planner({ prompt: "Do something.", parent_session_id: "parent-1", depth: 0 })

    // then
    if (result.kind !== "error") throw new Error(`Expected error resolution, got ${result.kind}`)
    expect(result.error.code).toBe("invalid_target")
    expect(result.error.message).toContain("requires a category, subagent_type, or model")
  })

  test("#given a disabled agent sharing a category name #when planned without an explicit model #then it is a typed error instead of a category fallthrough", () => {
    // given
    const agents = { ...BUILTIN_AGENTS, explore: { name: "explore", disable: true } }
    const planner = createTaskChildPlanner(
      { categories: { explore: { model: "google/gemini-3.1-pro" } } },
      agents,
      () => registry([model("anthropic", "claude-fable-5-1"), model("google", "gemini-3.1-pro")]),
    )

    // when
    const result = planner({
      prompt: "Find the auth flow.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "explore",
    })

    // then
    if (result.kind !== "error") throw new Error(`Expected error resolution, got ${result.kind}`)
    expect(result.error.code).toBe("unknown_target")
    expect(result.error.message).toContain('"explore"')
    expect(result.error.availableAgents).not.toContain("explore")
  })

  test("#given a disabled agent and explicit model #when planned via subagent_type #then the model cannot bypass disablement", () => {
    // given
    const agents = { ...BUILTIN_AGENTS, "plan-reviewer": { name: "plan-reviewer", disable: true } }
    const planner = createTaskChildPlanner({}, agents, () => undefined)

    // when
    const result = planner({
      prompt: "Review this design.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "plan-reviewer",
      model: "openai/gpt-5.5",
    })

    // then
    if (result.kind !== "error") throw new Error(`Expected error resolution, got ${result.kind}`)
    expect(result.error.code).toBe("unknown_target")
    expect(result.error.availableAgents).toEqual([
      "explore",
      "omo-native-code-reviewer",
      "omo-native-gate-reviewer",
      "omo-native-qa-executor",
      "plan-consultant",
    ])
  })

  test("#given an unknown subagent_type #when planned #then the unknown-target error lists available agents and categories", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () => registry([model("anthropic", "claude-opus-5-5")]))

    // when
    const result = planner({
      prompt: "Do something.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "nonexistent",
    })

    // then
    if (result.kind !== "error") throw new Error(`Expected error resolution, got ${result.kind}`)
    expect(result.error.code).toBe("unknown_target")
    expect(result.error.availableAgents).toEqual([
      "explore",
      "omo-native-code-reviewer",
      "omo-native-gate-reviewer",
      "omo-native-qa-executor",
      "plan-consultant",
      "plan-reviewer",
    ])
    // unspecified-high survives when its Opus 5.5 rung resolves; deep's
    // Astra-only chain is dead, so the dead-chain gate excludes it.
    expect(result.error.availableCategories).toContain("unspecified-high")
    expect(result.error.availableCategories).not.toContain("deep")
  })

  test("#given subagent_type naming a builtin agent whose chain no registry model satisfies #when planned #then it reports model_unavailable with the agent list", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () => registry([model("acme", "unrelated-1")]))

    // when
    const result = planner({
      prompt: "Find the auth flow.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "explore",
    })

    // then
    if (result.kind !== "error") throw new Error(`Expected error resolution, got ${result.kind}`)
    expect(result.error.code).toBe("model_unavailable")
    expect(result.error.message).toContain('Agent "explore"')
    expect(result.error.message).toContain("agents.explore.model")
    expect(result.error.availableAgents).toEqual([
      "explore",
      "omo-native-code-reviewer",
      "omo-native-gate-reviewer",
      "omo-native-qa-executor",
      "plan-consultant",
      "plan-reviewer",
    ])
  })
})

describe("createTaskChildPlanner plan variant", () => {
  test("#given a category with an explicit reasoning effort and a variant #when planned #then the applied variant is the reasoning effort", () => {
    // given
    const planner = createTaskChildPlanner(
      {
        categories: {
          deep: {
            model: "google/gemini-3.1-pro",
            variant: "high",
            reasoningEffort: "xhigh",
          },
        },
      },
      {},
      () => registry([model("google", "gemini-3.1-pro")]),
    )

    // when
    const result = planner({
      prompt: "Find the hard bug.",
      parent_session_id: "parent-1",
      depth: 0,
      category: "deep",
    })

    // then
    const resolved = expectResolved(result)
    expect(resolved.plan.variant).toBe("xhigh")
    expect(resolved.plan.resolved_model).toMatchObject({ reasoning_effort: "xhigh", variant: "high" })
  })

  test("#given a category with reasoning effort only #when planned #then the public plan carries that effort", () => {
    // given
    const planner = createTaskChildPlanner(
      {
        categories: {
          deep: {
            model: "google/gemini-3.1-pro",
            reasoningEffort: "xhigh",
          },
        },
      },
      {},
      () => registry([model("google", "gemini-3.1-pro")]),
    )

    // when
    const result = planner({
      prompt: "Find the hard bug.",
      parent_session_id: "parent-1",
      depth: 0,
      category: "deep",
    })

    // then
    expect(expectResolved(result).plan.variant).toBe("xhigh")
  })

  test("#given a category with variant only #when planned #then the public plan carries that variant", () => {
    // given
    const planner = createTaskChildPlanner(
      {
        categories: {
          deep: {
            model: "google/gemini-3.1-pro",
            variant: "high",
          },
        },
      },
      {},
      () => registry([model("google", "gemini-3.1-pro")]),
    )

    // when
    const result = planner({
      prompt: "Find the hard bug.",
      parent_session_id: "parent-1",
      depth: 0,
      category: "deep",
    })

    // then
    expect(expectResolved(result).plan.variant).toBe("high")
  })

  test("#given a category resolving a variant-bearing fallback without reasoning effort #when planned #then the applied variant is the resolved variant", () => {
    // given
    const planner = createTaskChildPlanner({}, {}, () => registry([model("anthropic", "claude-fable-5-1")]))

    // when
    const result = planner({
      prompt: "Think hard.",
      parent_session_id: "parent-1",
      depth: 0,
      category: "visual-engineering",
    })

    // then
    expect(expectResolved(result).plan.variant).toBe("max")
  })

  test("#given an explicit provider model #when planned #then no variant is applied", () => {
    // given
    const planner = createTaskChildPlanner({}, {}, () => registry([model("openai", "gpt-5.5")]))

    // when
    const result = planner({
      prompt: "Use this model directly.",
      parent_session_id: "parent-1",
      depth: 0,
      model: "openai/gpt-5.5",
    })

    // then
    expect(expectResolved(result).plan.variant).toBeUndefined()
  })

  test("#given plan-reviewer resolves a variant-bearing chain entry #when planned #then the applied variant matches the resolved model", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () => registry([model("openai", "gpt-6.3-astra")]))

    // when
    const result = planner({
      prompt: "Review the plan.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "plan-reviewer",
    })

    // then
    const resolved = expectResolved(result)
    expect(resolved.plan.model).toBe("openai/gpt-6.3-astra")
    expect(resolved.plan.variant).toBe("xhigh")
  })
})

describe("createTaskChildPlanner reviewer category routing", () => {
  test("#given omo.json overrides categories.deep.model #when the gate reviewer is planned #then the override reaches the agent-sourced model", () => {
    // given
    const planner = createTaskChildPlanner(
      { categories: { deep: { model: "openai/gpt-5.6-terra" } } },
      BUILTIN_AGENTS,
      () => registry([model("openai", "gpt-5.6-terra")]),
    )

    // when
    const result = planner({
      prompt: "Review the gate.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "omo-native-gate-reviewer",
    })

    // then
    const resolved = expectResolved(result)
    expect(resolved.plan.model).toBe("openai/gpt-5.6-terra")
    expect(resolved.plan.resolved_model?.source).toBe("agent")
    expect(resolved.plan.agentType).toBe("omo-native-gate-reviewer")
  })

  test("#given a registry serving deep and unspecified-high #when the gate reviewer is planned #then the deep model wins at high effort and unspecified-high extends the runtime chain", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () =>
      registry([model("openai", "gpt-6.3-astra"), model("anthropic", "claude-opus-5-5")]),
    )

    // when
    const result = planner({
      prompt: "Review the gate.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "omo-native-gate-reviewer",
    })

    // then
    const resolved = expectResolved(result)
    expect(resolved.plan.model).toBe("openai/gpt-6.3-astra")
    expect(resolved.plan.variant).toBe("high")
    expect(resolved.plan.fallback_models?.map((record) => record.display)).toContain("anthropic/claude-opus-5-5")
    expect(resolved.plan.instructions).toBe(BUILTIN_AGENTS["omo-native-gate-reviewer"]?.prompt)
    expect(resolved.plan.agentExecutionMode).toBe("in-process")
  })

  test("#given a registry without the deep gate model #when the gate reviewer is planned #then unspecified-high supplies the model", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () => registry([model("anthropic", "claude-opus-5-5")]))

    // when
    const result = planner({
      prompt: "Review the gate.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "omo-native-gate-reviewer",
    })

    // then
    const resolved = expectResolved(result)
    expect(resolved.plan.model).toBe("anthropic/claude-opus-5-5")
    expect(resolved.plan.variant).toBe("high")
  })
})

describe("createTaskChildPlanner parent independence", () => {
  // A child's model is a pure function of the child's OWN target: the planner takes no parent
  // category, no parent model and keeps no per-parent state, so a fable-headed parent category can
  // never bleed into a child that asked for something else (#8348).
  test("#given one child spec #when planned after parents routed to two different categories #then the child resolves the same model both times", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () =>
      registry([
        model("anthropic", "claude-fable-5-1"),
        model("anthropic", "claude-opus-5-5"),
        model("openai", "gpt-6-luna-fast"),
      ]),
    )
    const child = {
      prompt: "Find the auth flow.",
      parent_session_id: "parent-1",
      depth: 1,
      subagent_type: "explore",
    } as const

    // when
    const fableParent = expectResolved(
      planner({ prompt: "Design it.", parent_session_id: "root", depth: 0, category: "architect" }),
    )
    const childUnderFableParent = expectResolved(planner(child))
    const highParent = expectResolved(
      planner({ prompt: "Ship it.", parent_session_id: "root", depth: 0, category: "unspecified-high" }),
    )
    const childUnderHighParent = expectResolved(planner(child))

    // then
    expect(fableParent.plan.model).toBe("anthropic/claude-fable-5-1")
    expect(highParent.plan.model).toBe("anthropic/claude-opus-5-5")
    expect(childUnderFableParent.plan.model).toBe("openai/gpt-6-luna-fast")
    expect(childUnderHighParent.plan.model).toBe(childUnderFableParent.plan.model)
    expect(childUnderFableParent.plan.category).toBeUndefined()
    expect(childUnderHighParent.plan.category).toBeUndefined()
  })

  test("#given a category child spec #when planned after parents routed to two different categories #then only the child's own category decides its model", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () =>
      registry([model("anthropic", "claude-fable-5-1"), model("anthropic", "claude-opus-5-5")]),
    )
    const child = {
      prompt: "Ship the fix.",
      parent_session_id: "parent-1",
      depth: 1,
      category: "unspecified-high",
    } as const

    // when
    planner({ prompt: "Design it.", parent_session_id: "root", depth: 0, category: "architect" })
    const childUnderFableParent = expectResolved(planner(child))
    planner({ prompt: "Ship it.", parent_session_id: "root", depth: 0, category: "unspecified-high" })
    const childUnderHighParent = expectResolved(planner(child))

    // then
    expect(childUnderFableParent.plan.model).toBe("anthropic/claude-opus-5-5")
    expect(childUnderHighParent.plan.model).toBe(childUnderFableParent.plan.model)
    expect(childUnderFableParent.plan.category).toBe("unspecified-high")
  })
})

describe("createTaskChildPlanner architect tool contract", () => {
  // Default contract (#12238): the builtin architect category is a write-capable lane. Only a
  // curated agentType or an explicit allow/deny list narrows a child's tools (child-options.ts),
  // so an architect plan carrying any of them would hand the child a read-only surface.
  test("#given the builtin architect category #when planned #then no agent type or tool narrowing rides the plan", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, () => registry([model("anthropic", "claude-fable-5-1")]))

    // when
    const result = expectResolved(
      planner({
        prompt: "Fix the off-by-one in src/range.ts.",
        parent_session_id: "root",
        depth: 0,
        category: "architect",
      }),
    )

    // then
    expect(result.plan.category).toBe("architect")
    expect(result.plan.agentType).toBeUndefined()
    expect(result.plan.toolAllowlist).toBeUndefined()
    expect(result.plan.toolDenylist).toBeUndefined()
    expect(result.plan.promptAppend).toBeDefined()
  })
})

describe("createTaskChildPlanner category tool denial", () => {
  function planDeepWithTools(
    tools: Record<string, boolean>,
    target: { readonly category: string; readonly model?: string } = { category: "deep" },
  ) {
    const planner = createTaskChildPlanner({ categories: { deep: { models: ["openai/gpt-6"], tools } } }, {}, () =>
      registry([model("openai", "gpt-6")]),
    )
    return expectResolved(
      planner({
        prompt: "Fix it.",
        parent_session_id: "root",
        depth: 0,
        ...target,
      }),
    ).plan
  }

  test("#given a category that sets a tool to false #when planned #then the plan denies that tool and allows nothing by name (#17764)", () => {
    // when
    const plan = planDeepWithTools({ mcp_db_query: false, read: true })

    // then
    expect(plan.toolDenylist).toEqual(["mcp_db_query"])
    expect(plan.toolAllowlist).toBeUndefined()
  })

  // A workpool agent may name a category, current or retired, and pin its model; the pin must not lift the denial.
  test.each(["deep", "ultrabrain"])(
    "#given a category that sets a tool to false #when planned as %s with a pinned model #then the plan still denies that tool (#17764)",
    (category) => {
      // when
      const plan = planDeepWithTools({ mcp_db_query: false, read: true }, { category, model: "openai/gpt-6" })

      // then
      expect(plan.toolDenylist).toEqual(["mcp_db_query"])
      expect(plan.toolAllowlist).toBeUndefined()
    },
  )

  test("#given a category that sets no tool to false #when planned #then no tool narrowing rides the plan (#17764)", () => {
    // when
    const plan = planDeepWithTools({ read: true })

    // then
    expect(plan.toolDenylist).toBeUndefined()
    expect(plan.toolAllowlist).toBeUndefined()
  })
})

// Q's standing model rule: a chain with no connected provider ends in a TYPED failure that names
// each model and the fix; nothing is substituted and no child is spawned.
describe("createTaskChildPlanner model refusals", () => {
  const proxyOnly = () => registry([model("proxy-router", "gpt-6-astra")])

  test("#given every provider of a category chain is unconnected #when planned #then the refusal carries the chain and the Settings fix", () => {
    // given
    const planner = createTaskChildPlanner({}, {}, proxyOnly)

    // when
    const result = planner({ prompt: "Find the hard bug.", parent_session_id: "parent-1", depth: 0, category: "quick" })

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") return
    expect(result.error.code).toBe("model_unavailable")
    expect(result.error.attempted_chain?.length).toBeGreaterThan(0)
    expect(result.error.message).toContain("categories.quick.model")
    expect(result.error.message).toContain("No child was spawned")
  })

  test("#given explore's chain has no connected provider #when planned #then the refusal carries the agent chain and agents.explore.model", () => {
    // given
    const planner = createTaskChildPlanner({}, BUILTIN_AGENTS, proxyOnly)

    // when
    const result = planner({
      prompt: "Find the auth flow.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "explore",
    })

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") return
    expect(result.error.code).toBe("model_unavailable")
    expect(result.error.attempted_chain?.length).toBeGreaterThan(0)
    // The chain branch must name a rung the chain actually carries: the pin text also names
    // agents.explore.model and the no-spawn fact, so asserting only those let a pinned-agent
    // regression pass as green.
    const firstRung = result.error.attempted_chain?.[0]?.model
    if (firstRung !== undefined) expect(result.error.message).toContain(firstRung)
    expect(result.error.message).toContain("agents.explore.model")
    expect(result.error.message).toContain("No child was spawned")
  })

  test("#given explore pinned to a model the registry does not serve #when planned #then the refusal names the pin, not its chain", () => {
    // given
    const explore = BUILTIN_AGENTS.explore
    if (explore === undefined) throw new Error("explore must ship as a builtin agent")
    const planner = createTaskChildPlanner({}, { explore: { ...explore, model: "openai/gpt-5.5" } }, proxyOnly)

    // when
    const result = planner({
      prompt: "Find the auth flow.",
      parent_session_id: "parent-1",
      depth: 0,
      subagent_type: "explore",
    })

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") return
    expect(result.error.message).toContain("openai/gpt-5.5")
    expect(result.error.message).toContain("agents.explore.model")
    expect(result.error.message).not.toContain("Chain, in order:")
  })

  test("#given a category pinned to a model the registry does not serve #when planned #then the refusal names the pin and the Settings key", () => {
    // given
    const planner = createTaskChildPlanner({ categories: { quick: { model: "openai/gpt-5.5" } } }, {}, proxyOnly)

    // when
    const result = planner({ prompt: "Find the hard bug.", parent_session_id: "parent-1", depth: 0, category: "quick" })

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") return
    expect(result.error.code).toBe("model_unavailable")
    expect(result.error.message).toContain("openai/gpt-5.5")
    expect(result.error.message).toContain("categories.quick.model")
  })
})
