import { describe, expect, test } from "bun:test"

import { unsafeTestValue } from "../../../../test-support/unsafe-test-value"
import { collectPendingBuiltinAgents } from "./builtin-agents/general-agents"
import { createMomusAgent } from "./momus"

type AgentSources = Parameters<typeof collectPendingBuiltinAgents>[0]["agentSources"]

describe("Momus GPT-6 Astra warm-cache registration", () => {
  test("registers no GPT-6 Astra lane: a Copilot setup with Copilot and Vercel Astra gets the Copilot Claude Opus rung", () => {
    // given
    const availableModels = new Set([
      "github-copilot/gpt-6-astra",
      "vercel/openai/gpt-6-astra",
      "github-copilot/claude-opus-5-5",
    ])

    // when
    const { pendingAgentConfigs } = collectPendingBuiltinAgents({
      agentSources: unsafeTestValue<AgentSources>({ momus: createMomusAgent }),
      agentMetadata: {},
      disabledAgents: [],
      agentOverrides: {},
      mergedCategories: {},
      availableModels,
      isFirstRunNoCache: false,
    })
    const config = pendingAgentConfigs.get("momus")

    // then
    expect(config?.model).toBe("github-copilot/claude-opus-5-5")
    expect(config?.variant).toBe("max")
  })
})
