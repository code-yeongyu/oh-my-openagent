import { describe, expect, test } from "bun:test"

import { OmoConfigSchema, collectAllowedProviders } from "@oh-my-opencode/omo-config-core"

import { transformOpenCodeSources } from "./transform-opencode"
import type { DiscoveredLegacyConfigSource } from "./index"

// omo#10378: an OpenCode-edition config that sets task.allowedProviders keeps that allowlist through the migration,
// so moving to omo.json never silently widens which providers a delegated child may run on.
const root: DiscoveredLegacyConfigSource = {
  baseRoot: "/home/alice/.config/opencode",
  configPath: "/home/alice/.config/opencode/oh-my-openagent.jsonc",
  kind: "user-config",
  path: "/home/alice/.config/opencode/oh-my-openagent.jsonc",
  precedence: 0,
}

const focused: DiscoveredLegacyConfigSource = {
  baseRoot: "/home/alice/.config/opencode",
  configPath: "/home/alice/.config/opencode/profiles/focused/oh-my-openagent.jsonc",
  kind: "profile-config",
  path: "/home/alice/.config/opencode/profiles/focused/oh-my-openagent.jsonc",
  precedence: 1,
  profile: "focused",
}

function allowedFor(document: Record<string, unknown>, profile?: string): readonly string[] | undefined {
  return collectAllowedProviders({
    layers: [{ config: document, source: { exists: true, loaded: true, path: "/tmp/omo.jsonc", scope: "user" } }],
    harness: "opencode",
    ...(profile === undefined ? {} : { profile }),
  })
}

describe("OpenCode config migration transform: task.allowedProviders", () => {
  test("#given a root and a narrower profile allowlist #when transformed #then both carry into [opencode] and other task keys are reported", () => {
    // given
    const sources = [
      { path: root.path, value: { task: { allowedProviders: ["opencodex", "anthropic"], max_depth: 3 } } },
      { path: focused.path, value: { task: { allowedProviders: ["opencodex"] } } },
    ]

    // when
    const result = transformOpenCodeSources({ discovered: [root, focused], scope: { kind: "user" }, sources })

    // then
    expect(OmoConfigSchema.safeParse(result.document).success).toBe(true)
    expect(result.document["[opencode]"]).toEqual({ task: { allowedProviders: ["opencodex", "anthropic"] } })
    expect(result.document.profiles).toEqual({
      focused: { "[opencode]": { task: { allowedProviders: ["opencodex"] } } },
    })
    expect(result.diagnostics).toEqual(["not imported: task.max_depth"])
    expect(allowedFor(result.document)).toEqual(["opencodex", "anthropic"])
    expect(allowedFor(result.document, "focused")).toEqual(["opencodex"])
  })

  test("#given a malformed allowlist #when transformed #then it carries as an empty list so it still allows no provider", () => {
    // given
    const sources = [{ path: root.path, value: { task: { allowedProviders: "opencodex" } } }]

    // when
    const result = transformOpenCodeSources({ discovered: [root], scope: { kind: "user" }, sources })

    // then
    expect(OmoConfigSchema.safeParse(result.document).success).toBe(true)
    expect(result.document["[opencode]"]).toEqual({ task: { allowedProviders: [] } })
    expect(allowedFor(result.document)).toEqual([])
  })

  test("#given a task block without an allowlist #when transformed #then nothing is imported and its keys are reported", () => {
    // given
    const sources = [{ path: root.path, value: { task: { max_depth: 2 } } }]

    // when
    const result = transformOpenCodeSources({ discovered: [root], scope: { kind: "user" }, sources })

    // then
    expect(result.document["[opencode]"]).toBeUndefined()
    expect(result.diagnostics).toEqual(["not imported: task.max_depth"])
  })
})
