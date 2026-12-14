import { describe, expect, test } from "bun:test"

import { loadConfiguredAgents } from "./agents-config"

function names(loaders: Parameters<typeof loadConfiguredAgents>[0]): string[] {
  return loadConfiguredAgents(loaders).map((agent) => agent.name)
}

describe("loadConfiguredAgents", () => {
  test("#given only injected loaders #when listed #then every builtin category is offered", () => {
    // when
    const list = names({
      env: {},
      homeDir: "/home/u",
      projectDir: "/repo",
      loadBuiltins: () => [],
      loadConfigAgents: () => ({}),
      loadConfigCategories: () => ({}),
      loadMarkdownAgents: () => [],
    })

    // then the Native catalogue, not a subset of what a config happens to override
    // Native's own catalogue: `deep` is not split here (the OpenCode edition splits it).
    expect(list).toContain("architect")
    expect(list).toContain("deep")
    expect(list).toContain("artistry")
    expect(list).toContain("writing")
  })

  test("#given a configured agent model #when listed #then the provider prefix is dropped", () => {
    // when
    const list = loadConfiguredAgents({
      env: {},
      homeDir: "/home/u",
      projectDir: "/repo",
      loadBuiltins: () => [],
      loadConfigAgents: () => ({ explore: { name: "explore", model: "my-provider/deepseek-v4.1-flash" } }),
      loadConfigCategories: () => ({}),
      loadMarkdownAgents: () => [],
    })

    // then
    expect(list.find((agent) => agent.name === "explore")?.model).toBe("deepseek-v4.1-flash")
  })

  test("#given a configured category #when listed #then it is added once", () => {
    // when
    const list = names({
      env: {},
      homeDir: "/home/u",
      projectDir: "/repo",
      loadBuiltins: () => [],
      loadConfigAgents: () => ({}),
      loadConfigCategories: () => ({ legacy: { model: "p/m" } }),
      loadMarkdownAgents: () => [],
    })

    // then
    expect(list.filter((name) => name === "legacy")).toHaveLength(1)
    expect(list).toContain("quick")
  })
})
