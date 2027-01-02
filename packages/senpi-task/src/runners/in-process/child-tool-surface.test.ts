import { describe, expect, test } from "bun:test"
import { Type } from "typebox"

import type { CreateAgentSessionOptions, SessionManager, ToolDefinition } from "@code-yeongyu/senpi"

import { DEFAULT_CATEGORIES } from "../../category"
import { BUILTIN_AGENTS, CURATED_READONLY_AGENT_NAMES } from "../../agents/builtin"
import { agentToolPolicy } from "../../agents/agent-tool-policy"
import { mapOmoConfigAgents } from "../../agents/omo-config-agents"
import { childEffectiveToolNames, escalatingHostTools } from "../../kernel-tools/nested-host-scope"
import { resolveKernelToolGrant } from "../../kernel-tools/resolve"
import { fakeKernelTools } from "./__fixtures__/kernel-tools-fakes"
import { buildChildSessionOptions } from "./child-options"
import { SENPI_SESSION_BUILTIN_NAMES } from "./host-tools"
import { mergeChildCustomTools } from "./shared-tool-filter"
import type { ChildSpec } from "../in-process"

const SENPI_DEFAULT_ACTIVE = ["read", "bash", "edit", "write", "grep"] as const

function tool(name: string): ToolDefinition {
  return {
    name,
    label: name,
    description: `parent tool ${name}`,
    parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
  }
}

function spec(
  policy: {
    readonly toolAllowlist?: readonly string[]
    readonly toolDenylist?: readonly string[]
    readonly memberScopedTools?: readonly ToolDefinition[]
  } = {},
): ChildSpec {
  return {
    taskId: "st_surface",
    cwd: process.cwd(),
    sessionDir: process.cwd(),
    depth: 1,
    parentSessionId: "parent",
    rootSessionId: "parent",
    prompt: "surface",
    includeTaskTools: true,
    ...policy,
  }
}

function runnerInstalled(options: CreateAgentSessionOptions): string[] {
  const custom = (options.customTools ?? []).map((entry) => entry.name)
  const registered = [...new Set([...SENPI_DEFAULT_ACTIVE, ...custom])]
  const deny = new Set(options.excludeTools ?? [])
  const allow = options.tools
  return registered.filter((name) => !deny.has(name) && (allow === undefined || allow.includes(name)))
}

function grantSide(
  parent: readonly ToolDefinition[],
  policy: { readonly toolAllowlist?: readonly string[]; readonly toolDenylist?: readonly string[] },
  memberScoped?: readonly ToolDefinition[],
): string[] {
  return [
    ...childEffectiveToolNames({
      childToolNames: mergeChildCustomTools(parent, memberScoped, {
        uiOnlyToolNames: ["memory"],
        includeTaskTools: true,
      }).map((entry) => entry.name),
      includeTaskTools: true,
      ...policy,
    }),
  ]
}

function runnerSide(
  parent: readonly ToolDefinition[],
  policy: { readonly toolAllowlist?: readonly string[]; readonly toolDenylist?: readonly string[] },
  memberScoped?: readonly ToolDefinition[],
): string[] {
  const options = buildChildSessionOptions({
    spec: spec({ ...policy, ...(memberScoped === undefined ? {} : { memberScopedTools: memberScoped }) }),
    sessionManager: {} as SessionManager,
    sharedParentTools: parent,
    uiOnlyToolNames: ["memory"],
  })
  return runnerInstalled(options)
}

describe("child tool surface is one list", () => {
  const parent = [tool("x_search"), tool("web_search"), tool("memory"), tool("task")]

  test("#given senpi session builtins #when the host-tool table is read #then it matches createAgentSession's default active names", () => {
    expect(SENPI_SESSION_BUILTIN_NAMES).toEqual([...SENPI_DEFAULT_ACTIVE])
  })

  test("#given every default category child #when grant-side and runner-installed sets are compared #then they are equal", () => {
    const policy = {}
    const grant = grantSide(parent, policy)
    const installed = runnerSide(parent, policy)
    expect(Object.keys(DEFAULT_CATEGORIES)).toContain("quick")
    expect(Object.keys(DEFAULT_CATEGORIES)).toContain("unspecified-high")
    expect(grant).toEqual(installed)
    expect(grant).toEqual(["read", "bash", "edit", "write", "grep", "x_search", "web_search", "task"])
  })

  test("#given an allowlist agent and a denylist agent #when grant-side and runner-installed sets are compared #then they are equal", () => {
    const allow = { toolAllowlist: ["read", "x_search"] as const }
    const deny = { toolDenylist: ["write"] as const }
    const member = [tool("member_read")]
    expect(grantSide(parent, allow)).toEqual(runnerSide(parent, allow))
    expect(grantSide(parent, deny)).toEqual(runnerSide(parent, deny))
    expect(grantSide(parent, allow, member)).toEqual(runnerSide(parent, allow, member))
    expect(grantSide(parent, allow)).toEqual(["read", "x_search"])
    expect(grantSide(parent, deny)).toEqual(["read", "bash", "edit", "grep", "x_search", "web_search", "task"])
  })

  test("#given a synthetic write-capable parent tool the child lacks #when the grant is resolved #then it is refused as tools_unavailable", async () => {
    const capability = fakeKernelTools()
    capability.define({ name: "lookup" })
    const names = mergeChildCustomTools([tool("synthetic_write")], undefined, {}).map((entry) => entry.name)
    const escalating = escalatingHostTools({ childToolNames: names, toolAllowlist: ["read"] })
    const resolved = await resolveKernelToolGrant({
      requestedNames: ["lookup"],
      capability,
      executionMode: "in-process",
      existingToolNames: names,
      toolAllowlist: ["read"],
    })

    expect(escalating).toContain("synthetic_write")
    expect(resolved).toMatchObject({ kind: "denied", code: "tools_unavailable" })
  })
})

describe("curated agents' restricted tool under its old and new name (#18356)", () => {
  const parent = [tool("bash"), tool("gh_curl"), tool("web_search")]

  for (const agent of CURATED_READONLY_AGENT_NAMES) {
    test.each([
      ["no override", {}, true],
      ["tools allowing bash", { tools: { read: true, bash: true } }, true],
      ["tools allowing gh_curl", { tools: { read: true, gh_curl: true } }, true],
      ["tools allowing neither", { tools: { read: true } }, false],
      ["tools denying bash", { tools: { read: true, gh_curl: true, bash: false } }, false],
      ["disallowed_tools naming bash", { disallowed_tools: ["bash"] }, false],
      ["disallowed_tools naming gh_curl", { disallowed_tools: ["gh_curl"] }, false],
    ])(
      `#given ${agent} with %s in user settings #when its tools are installed #then gh_curl follows the policy and the shell stays excluded`,
      (_name, config, expected) => {
        // given / when
        const definition = { ...BUILTIN_AGENTS[agent], ...mapOmoConfigAgents({ agents: { [agent]: config } })[agent] }
        const options = buildChildSessionOptions({
          spec: { ...spec(agentToolPolicy(definition)), agentType: agent },
          sessionManager: {} as SessionManager,
          sharedParentTools: parent,
          uiOnlyToolNames: [],
        })

        // then
        const installed = runnerInstalled(options)
        expect(installed.includes("gh_curl")).toBe(expected)
        expect(installed).not.toContain("bash")
        expect(options.excludeTools).toContain("bash")
        if (agentToolPolicy(definition).toolDenylist?.includes("bash"))
          expect(options.excludeTools).toContain("gh_curl")
      },
    )
  }

  test("#given a parent tool that happens to be named gh_curl #when a curated child is built #then only omo's restricted tool carries that name", () => {
    // given / when
    const options = buildChildSessionOptions({
      spec: { ...spec(), agentType: "explore" },
      sessionManager: {} as SessionManager,
      sharedParentTools: parent,
      uiOnlyToolNames: [],
    })

    // then
    const named = (options.customTools ?? []).filter((entry) => entry.name === "gh_curl")
    expect(named).toHaveLength(1)
    expect(named).not.toContain(parent[1])
  })
})
