/// <reference types="bun-types" />

import { beforeEach, describe, expect, mock, test } from "bun:test"
import type { PluginInput } from "@opencode-ai/plugin"
import type { AgentOverrides } from "../../config/schema"
import type { BackgroundManager } from "../../features/background-agent"
import { clearCallableAgentsCache } from "./agent-resolver"
import { createCallOmoAgent } from "./tools"

// omo#10378: call_omo_agent is a subagent route too: task.allowedProviders refuses an unlisted provider before any
// launch and cuts the fallback chain it launches with.

type LaunchInput = { fallbackChain?: Array<{ providers: string[]; model: string }> }

const ctx = {
  client: { app: { agents: mock(() => Promise.resolve({ data: [{ name: "explore", mode: "subagent" }] })) } },
  directory: "/test",
} as unknown as PluginInput

async function call(agentOverrides: AgentOverrides, allowed: readonly string[] | undefined) {
  const launch = mock((_input: LaunchInput) =>
    Promise.resolve({ id: "task-1", sessionId: "sub", description: "d", agent: "explore", status: "pending" }),
  )
  const manager = { launch, getTask: mock(() => undefined) } as unknown as BackgroundManager
  const tool = createCallOmoAgent(ctx, manager, [], agentOverrides, undefined, undefined, () => allowed)
  const result: unknown = await tool.execute(
    { description: "d", prompt: "p", subagent_type: "explore", run_in_background: true },
    { sessionID: "s", messageID: "m", agent: "a", abort: new AbortController().signal } as never,
  )
  return { result: String(result), launches: launch.mock.calls.map((args) => args[0]) }
}

describe("call_omo_agent under task.allowedProviders", () => {
  beforeEach(() => clearCallableAgentsCache())

  test("#given an agent model on an unlisted provider #when called #then it is refused and nothing launches", async () => {
    const { result, launches } = await call({ explore: { model: "opengateway/deepseek/deepseek-v4-pro" } }, [
      "opencodex",
    ])
    expect(result).toContain('"opengateway"')
    expect(result).toContain("task.allowedProviders")
    expect(launches).toEqual([])
  })

  test("#given a listed model with fallbacks #when called #then it launches with only listed fallbacks", async () => {
    const { launches } = await call(
      { explore: { model: "opencodex/glm-5.3", fallback_models: ["opengateway/glm-5.3", "opencodex/kimi-k3"] } },
      ["opencodex"],
    )
    expect(launches[0]?.fallbackChain?.map((entry) => entry.providers)).toEqual([["opencodex"]])
  })

  test("#given no allowlist #when called #then today's route launches", async () => {
    const { launches } = await call({ explore: { model: "opengateway/deepseek/deepseek-v4-pro" } }, undefined)
    expect(launches).toHaveLength(1)
  })
})
