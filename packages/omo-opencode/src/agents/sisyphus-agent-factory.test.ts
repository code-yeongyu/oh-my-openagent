import { describe, expect, test } from "bun:test"
import { createSisyphusAgent } from "./sisyphus"

function permissionValue(permission: ReturnType<typeof createSisyphusAgent>["permission"], key: string): unknown {
  return Object.entries(permission ?? {}).find(([permissionKey]) => permissionKey === key)?.[1]
}

describe("createSisyphusAgent", () => {
  describe("#given any Sisyphus model", () => {
    test("#when creating the agent #then exposes the primary facade contract", () => {
      // given
      const model = "anthropic/claude-sonnet-4-6"

      // when
      const agent = createSisyphusAgent(model)

      // then
      expect(createSisyphusAgent.mode).toBe("primary")
      expect(agent.mode).toBe("primary")
      expect(agent.model).toBe(model)
      expect(agent.maxTokens).toBe(64000)
      expect(agent.color).toBe("#00CED1")
      expect(agent.permission).toMatchObject({
        question: "allow",
        call_omo_agent: "deny",
      })
    })
  })

  describe("#given routed native prompt models", () => {
    test("#when selecting a tracking mode #then wires the matching tool contract", () => {
      // given
      const models = ["openai/gpt-5.5", "openai/gpt-5.6-sol"]

      for (const model of models) {
        // when
        const taskAgent = createSisyphusAgent(model, undefined, undefined, undefined, undefined, true)
        const todoAgent = createSisyphusAgent(model, undefined, undefined, undefined, undefined, false)

        // then
        expect(taskAgent.prompt).toContain("task_create")
        expect(taskAgent.prompt).toContain("task_update")
        expect(taskAgent.prompt).not.toContain("todowrite")
        expect(todoAgent.prompt).toContain("todowrite")
        expect(todoAgent.prompt).not.toContain("task_create")
        expect(todoAgent.prompt).not.toContain("task_update")
      }
    })
  })

  describe("#given Sisyphus models using medium reasoning effort", () => {
    test("#when creating agents #then preserves reasoning and leaves apply_patch available", () => {
      // given
      const models = ["openai/gpt-5.5", "openai/gpt-5.4", "opencode-go/kimi-k3", "kimi-for-coding/k3-256k"]

      for (const model of models) {
        // when
        const agent = createSisyphusAgent(model)

        // then
        expect(agent.reasoningEffort).toBe("medium")
        expect(permissionValue(agent.permission, "apply_patch")).toBeUndefined()
        expect(agent.thinking).toBeUndefined()
      }
    })
  })

  describe("#given Claude-family Sisyphus models", () => {
    test("#when creating agents #then preserves current thinking config split", () => {
      // given
      const opus47Agent = createSisyphusAgent("anthropic/claude-opus-4-7")
      const opus48Agent = createSisyphusAgent("anthropic/claude-opus-4-8")
      const opus5Agent = createSisyphusAgent("anthropic/claude-opus-5-5")
      const fable5Agent = createSisyphusAgent("anthropic/claude-fable-5")
      const sonnetAgent = createSisyphusAgent("anthropic/claude-sonnet-4-6")

      // then
      expect(opus47Agent.thinking).toBeUndefined()
      expect(opus48Agent.thinking).toBeUndefined()
      expect(opus5Agent.thinking).toBeUndefined()
      expect(fable5Agent.thinking).toBeUndefined()
      expect(sonnetAgent.thinking).toEqual({
        type: "enabled",
        budgetTokens: 32000,
      })
    })
  })

  describe("#given a GLM Sisyphus model", () => {
    test("#when creating the agent #then uses the GLM-native prompt with bare config", () => {
      // given
      const model = "zai/glm-5.2"

      // when
      const agent = createSisyphusAgent(model)

      // then - glm routes to its own variant, not the default prompt
      expect(agent.prompt).not.toBe(createSisyphusAgent("anthropic/claude-sonnet-4-6").prompt)
      expect(agent.thinking).toBeUndefined()
      expect(agent.reasoningEffort).toBeUndefined()
    })
  })

  describe("#given Grok 4.5/4.6 Sisyphus models", () => {
    test("#when creating agents #then uses the Grok-native prompt with high effort and no thinking", () => {
      // given
      const models = ["xai/grok-4.6", "x-ai/grok-4.5"]

      for (const model of models) {
        // when
        const agent = createSisyphusAgent(model)

        // then - grok 4.5/4.6 route to the shared grok variant, not the default prompt
        expect(agent.prompt).not.toBe(createSisyphusAgent("anthropic/claude-sonnet-4-6").prompt)
        expect(agent.reasoningEffort).toBe("high")
        expect(agent.thinking).toBeUndefined()
      }
    })

    test("#when creating agents for Grok 4.7 #then uses the Grok-native prompt with high effort and no thinking", () => {
      // given - #10171: reported ids fell through to the Claude branch (thinking block, no effort)
      // because the factory compared the preset name with dashes while the engine preset is "grok-4.7".
      const models = ["xai/grok-4.7", "cursor/grok-4.7"]

      for (const model of models) {
        // when
        const agent = createSisyphusAgent(model)

        expect(agent.prompt).toContain('"preset":"grok-4.7"')
        expect(agent.reasoningEffort).toBe("high")
        expect(agent.thinking).toBeUndefined()
      }
    })

    test("#when creating agents for other grok ids #then keeps the fallback family", () => {
      // given
      const models = ["x-ai/grok-4.20", "xai/grok-4-1-fast-reasoning", "x-ai/grok-code-fast-1", "xai/grok-4.70"]
      const grokPrompt = createSisyphusAgent("xai/grok-4.6").prompt

      for (const model of models) {
        // when
        const agent = createSisyphusAgent(model)

        // then - unrecognized grok ids fall back to the default family
        expect(agent.prompt).not.toBe(grokPrompt)
        expect(agent.reasoningEffort).toBeUndefined()
      }
    })
  })

  describe("#given a Gemini model", () => {
    test("#when creating the agent #then uses the Gemini-corrected prompt with thinking enabled", () => {
      // given
      const model = "google/gemini-3.1-pro"

      // when
      const agent = createSisyphusAgent(model)

      // then - gemini routes to its own corrected variant, not the default prompt
      expect(agent.prompt).not.toBe(createSisyphusAgent("anthropic/claude-sonnet-4-6").prompt)
      expect(agent.thinking).toEqual({
        type: "enabled",
        budgetTokens: 32000,
      })
    })
  })

  // #9538: the model copies a format example as the shape of its reply, so one written as a markdown
  // quote line turned whole answers into blockquotes.
  describe("#given every routed prompt family", () => {
    test("#when creating the agent #then no format example is a markdown quote line", () => {
      const models = [
        "opencode-go/kimi-k3",
        "moonshotai/kimi-k2.6",
        "opencode-go/kimi-k2.7",
        "openai/gpt-5.5",
        "openai/gpt-5.4",
        "anthropic/claude-opus-4-7",
        "anthropic/claude-opus-4-8",
        "anthropic/claude-opus-5",
        "anthropic/claude-fable-5",
        "xai/grok-4.6",
        "zai/glm-5.2",
        "google/gemini-3.1-pro",
        "anthropic/claude-sonnet-4-6",
      ]

      for (const model of models) {
        const quoted = (createSisyphusAgent(model).prompt ?? "")
          .split("\n")
          .filter((line) => /^\s*>.*\[[^\]]+\]/.test(line))
        expect({ model, quoted }).toEqual({ model, quoted: [] })
      }
    })
  })
})
