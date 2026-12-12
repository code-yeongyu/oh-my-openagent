/// <reference path="../../../../bun-test.d.ts" />
/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { updateCodexConfig } from "./codex-config-toml"

const ALWAYS_ON_FEATURES = ["plugins", "plugin_hooks"] as const
const AUTONOMOUS_PERMISSION_FEATURES = ["unified_exec", "goals"] as const
// Codex enables `multi_agent` by default since 0.118 and deprecates the key (it warns on every start), so the
// installer drops it whatever its value instead of writing it (#16429).
const DEPRECATED_MULTI_AGENT_KEY = /^\s*multi_agent\s*=/m

describe("codex-config autonomous features", () => {
  test("#given autonomous permissions requested #when updating config #then enables Codex autonomy feature flags", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-autonomous-features-"))
    const configPath = join(root, "config.toml")
    await writeFile(
      configPath,
      [
        'network_access = "disabled"',
        "",
        "[features]",
        "multi_agent = false",
        "unified_exec = false",
        "goals = false",
        "",
      ].join("\n"),
    )

    // when
    await updateCodexConfig({
      configPath,
      repoRoot: "/repo/packages/omo-codex",
      marketplaceName: "debug",
      marketplaceSource: { sourceType: "local", source: "/repo/packages/omo-codex" },
      pluginNames: ["omo"],
      autonomousPermissions: true,
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content).not.toMatch(/^\s*network_access\s*=/m)
    expect(content).not.toMatch(DEPRECATED_MULTI_AGENT_KEY)
    for (const featureName of ALWAYS_ON_FEATURES) {
      expect(content).toContain(`${featureName} = true`)
    }
    for (const featureName of AUTONOMOUS_PERMISSION_FEATURES) {
      expect(content).toContain(`${featureName} = true`)
    }
  })

  test("#given autonomous permissions disabled #when updating config #then keeps native Codex feature flags enabled", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-autonomous-features-disabled-"))
    const configPath = join(root, "config.toml")
    await writeFile(
      configPath,
      [
        'network_access = "disabled"',
        "",
        "[features]",
        "multi_agent = false",
        "unified_exec = false",
        "goals = false",
        "",
      ].join("\n"),
    )

    // when
    await updateCodexConfig({
      configPath,
      repoRoot: "/repo/packages/omo-codex",
      marketplaceName: "debug",
      marketplaceSource: { sourceType: "local", source: "/repo/packages/omo-codex" },
      pluginNames: ["omo"],
      autonomousPermissions: false,
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content).toContain('network_access = "disabled"')
    expect(content).not.toMatch(DEPRECATED_MULTI_AGENT_KEY)
    for (const featureName of ALWAYS_ON_FEATURES) {
      expect(content).toContain(`${featureName} = true`)
    }
    for (const featureName of AUTONOMOUS_PERMISSION_FEATURES) {
      expect(content).toContain(`${featureName} = false`)
    }
  })

  test("#given existing child_agents_md=true setting #when updating config #then removes the unsupported feature", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-child-agents-true-"))
    const configPath = join(root, "config.toml")
    await writeFile(configPath, ["[features]", "child_agents_md = true", ""].join("\n"))

    // when
    await updateCodexConfig({
      configPath,
      repoRoot: "/repo/packages/omo-codex",
      marketplaceName: "debug",
      marketplaceSource: { sourceType: "local", source: "/repo/packages/omo-codex" },
      pluginNames: ["omo"],
      autonomousPermissions: true,
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content).not.toContain("child_agents_md")
  })

  test("#given existing child_agents_md=false setting #when updating config #then removes the unsupported feature", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-child-agents-false-"))
    const configPath = join(root, "config.toml")
    await writeFile(configPath, ["[features]", "child_agents_md = false", ""].join("\n"))

    // when
    await updateCodexConfig({
      configPath,
      repoRoot: "/repo/packages/omo-codex",
      marketplaceName: "debug",
      marketplaceSource: { sourceType: "local", source: "/repo/packages/omo-codex" },
      pluginNames: ["omo"],
      autonomousPermissions: true,
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content).not.toContain("child_agents_md")
  })

  test("#given config without child_agents_md #when updating config #then does not add unsupported feature key", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-child-agents-absent-"))
    const configPath = join(root, "config.toml")

    // when
    await updateCodexConfig({
      configPath,
      repoRoot: "/repo/packages/omo-codex",
      marketplaceName: "debug",
      marketplaceSource: { sourceType: "local", source: "/repo/packages/omo-codex" },
      pluginNames: ["omo"],
      autonomousPermissions: true,
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content).not.toContain("child_agents_md")
  })
})
