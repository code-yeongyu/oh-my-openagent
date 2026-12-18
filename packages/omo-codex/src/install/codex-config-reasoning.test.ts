/// <reference path="../../../../bun-test.d.ts" />
/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { updateCodexConfig } from "./codex-config-toml"
import { readCodexModelCatalog } from "./codex-model-catalog"

describe("codex-config-reasoning unified reasoning override", () => {
  test("#given reasoning override #when updating config #then override wins over catalog default", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-reasoning-override-"))
    const configPath = join(root, "config.toml")

    // when
    await updateCodexConfig({
      configPath,
      repoRoot: "/repo/packages/omo-codex",
      marketplaceName: "debug",
      marketplaceSource: { sourceType: "local", source: "/repo/packages/omo-codex" },
      pluginNames: ["omo"],
      reasoning: "xhigh",
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content).toContain('model_reasoning_effort = "xhigh"')
    expect(content).not.toContain('model_reasoning_effort = "high"')
  })

  test("#given off reasoning override #when updating config #then maps to codex wire spelling none", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-reasoning-off-"))
    const configPath = join(root, "config.toml")

    // when
    await updateCodexConfig({
      configPath,
      repoRoot: "/repo/packages/omo-codex",
      marketplaceName: "debug",
      marketplaceSource: { sourceType: "local", source: "/repo/packages/omo-codex" },
      pluginNames: ["omo"],
      reasoning: "off",
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content).toContain('model_reasoning_effort = "none"')
  })

  test("#given unknown reasoning token #when updating config #then catalog default is kept", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-reasoning-unknown-"))
    const configPath = join(root, "config.toml")

    // when
    await updateCodexConfig({
      configPath,
      repoRoot: "/repo/packages/omo-codex",
      marketplaceName: "debug",
      marketplaceSource: { sourceType: "local", source: "/repo/packages/omo-codex" },
      pluginNames: ["omo"],
      reasoning: "ultrathink",
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content).toContain('model_reasoning_effort = "high"')
  })
})

describe("codex-config-reasoning", () => {
  test("#given empty Codex config #when updating config #then sets worker model and reasoning defaults", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-reasoning-"))
    const configPath = join(root, "config.toml")

    // when
    await updateCodexConfig({
      configPath,
      repoRoot: "/repo/packages/omo-codex",
      marketplaceName: "debug",
      marketplaceSource: { sourceType: "local", source: "/repo/packages/omo-codex" },
      pluginNames: ["omo"],
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content).toContain('model = "gpt-6.3-astra"')
    expect(content).toContain("model_context_window = 600000")
    expect(content).toContain('model_reasoning_effort = "high"')
    expect(content).toContain('plan_mode_reasoning_effort = "xhigh"')
  })

  test("#given existing model and reasoning config #when updating config #then replaces stale defaults without duplicate keys", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-reasoning-existing-"))
    const configPath = join(root, "config.toml")
    await writeFile(
      configPath,
      [
        'model = "gpt-5.5"',
        "model_context_window = 272000",
        'model_reasoning_effort = "low"',
        'plan_mode_reasoning_effort = "medium"',
        "",
        "[features]",
        "plugins = false",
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
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content.match(/^model\s*=/gm)).toHaveLength(1)
    expect(content.match(/^model_context_window\s*=/gm)).toHaveLength(1)
    expect(content.match(/^model_reasoning_effort\s*=/gm)).toHaveLength(1)
    expect(content.match(/^plan_mode_reasoning_effort\s*=/gm)).toHaveLength(1)
    expect(content).toContain('model = "gpt-6.3-astra"')
    expect(content).toContain("model_context_window = 600000")
    expect(content).toContain('model_reasoning_effort = "high"')
    expect(content).toContain('plan_mode_reasoning_effort = "xhigh"')
    expect(content).not.toContain("model_context_window = 272000")
    expect(content).not.toContain('model_reasoning_effort = "low"')
    expect(content).not.toContain('plan_mode_reasoning_effort = "medium"')
    expect(content).toContain("[features]")
    expect(content).toContain("plugins = true")
  })

  test("#given user-customized model config #when updating config #then preserves user reasoning values", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-reasoning-custom-"))
    const configPath = join(root, "config.toml")
    await writeFile(
      configPath,
      [
        'model = "my-private-model"',
        "model_context_window = 123456",
        'model_reasoning_effort = "medium"',
        'plan_mode_reasoning_effort = "medium"',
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
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content).toContain('model = "my-private-model"')
    expect(content).toContain("model_context_window = 123456")
    expect(content).toContain('model_reasoning_effort = "medium"')
    expect(content).toContain('plan_mode_reasoning_effort = "medium"')
  })

  // The shipped plugin/model-catalog.json and the in-code fallback must agree on which GPT-6 Astra
  // root profile LazyCodex itself wrote, so an install on either path upgrades it and nothing else.
  test.each([
    ["gpt-6-astra", "shipped catalog", join(import.meta.dir, "..", ".."), 600_000, "gpt-6.3-astra", 600_000],
    ["gpt-6-astra", "fallback catalog", "/repo/packages/omo-codex", 600_000, "gpt-6.3-astra", 600_000],
    ["gpt-6-astra", "shipped catalog", join(import.meta.dir, "..", ".."), 400_000, "gpt-6-astra", 400_000],
    ["gpt-6-astra", "fallback catalog", "/repo/packages/omo-codex", 400_000, "gpt-6-astra", 400_000],
    ["gpt-6.2-astra", "shipped catalog", join(import.meta.dir, "..", ".."), 600_000, "gpt-6.3-astra", 600_000],
    ["gpt-6.2-astra", "fallback catalog", "/repo/packages/omo-codex", 600_000, "gpt-6.3-astra", 600_000],
    ["gpt-6.2-astra", "shipped catalog", join(import.meta.dir, "..", ".."), 400_000, "gpt-6.2-astra", 400_000],
    ["gpt-6.2-astra", "fallback catalog", "/repo/packages/omo-codex", 400_000, "gpt-6.2-astra", 400_000],
  ])(
    "#given %s with the %s at window %d #when updating config #then root model is %s at %d",
    async (installedModel, _label, repoRoot, window, expectedModel, expectedWindow) => {
      // given
      const root = await mkdtemp(join(tmpdir(), "omo-codex-config-reasoning-astra-"))
      const configPath = join(root, "config.toml")
      await writeFile(
        configPath,
        [
          `model = "${installedModel}"`,
          `model_context_window = ${window}`,
          'model_reasoning_effort = "high"',
          'plan_mode_reasoning_effort = "xhigh"',
          "",
        ].join("\n"),
      )

      // when
      await updateCodexConfig({
        configPath,
        repoRoot,
        marketplaceName: "debug",
        marketplaceSource: { sourceType: "local", source: repoRoot },
        pluginNames: ["omo"],
      })

      // then
      const content = await readFile(configPath, "utf8")
      expect(content).toContain(`model = "${expectedModel}"`)
      expect(content).toContain(`model_context_window = ${expectedWindow}`)
    },
  )

  test("#given bundled model catalog #when updating config #then reads defaults from catalog", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-reasoning-catalog-"))
    const repoRoot = join(root, "omo-codex")
    const configPath = join(root, "config.toml")
    await mkdir(join(repoRoot, "plugin"), { recursive: true })
    await writeFile(
      join(repoRoot, "plugin", "model-catalog.json"),
      JSON.stringify({
        version: "test.catalog",
        current: {
          model: "catalog-default",
          model_context_window: 123456,
          model_reasoning_effort: "medium",
          plan_mode_reasoning_effort: "high",
        },
        managedProfiles: [],
      }),
    )

    // when
    await updateCodexConfig({
      configPath,
      repoRoot,
      marketplaceName: "debug",
      marketplaceSource: { sourceType: "local", source: repoRoot },
      pluginNames: ["omo"],
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content).toContain('model = "catalog-default"')
    expect(content).toContain("model_context_window = 123456")
    expect(content).toContain('model_reasoning_effort = "medium"')
    expect(content).toContain('plan_mode_reasoning_effort = "high"')
  })

  test("#given fallback Codex model catalog #when catalog file is unavailable #then no managed preset uses pure GPT-5.4", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-fallback-catalog-"))

    // when
    const catalog = await readCodexModelCatalog(root)

    // then
    expect(catalog.current.model).toBe("gpt-6.3-astra")
    expect(catalog.managedProfiles.map((profile) => profile.model)).not.toContain("gpt-5.4")
  })
})
