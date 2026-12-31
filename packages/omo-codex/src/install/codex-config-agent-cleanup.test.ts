/// <reference path="../../../../bun-test.d.ts" />
/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { updateCodexConfig } from "./codex-config-toml"

describe("codex config managed agent cleanup", () => {
  test.each([
    ["shipped", false],
    ["missing", false],
    ["edited", true],
    ["custom path", true],
    ["still bundled", true],
  ] as const)("executor upgrade with %s role retains registration: %s", async (scenario, keep) => {
    // given the last executor distributed before #6049, alongside a retired librarian
    const root = await mkdtemp(join(tmpdir(), "codex-retirement-"))
    try {
      const configPath = join(root, "config.toml")
      const file = join(root, "agents", "lazycodex-executor.toml")
      const stock = await readFile(join(import.meta.dir, "__fixtures__", "retired-executor.toml"), "utf8")
      const content = scenario === "edited" ? stock.replace("implementation executor", "personal executor") : stock
      const configFile = scenario === "custom path" ? "./my-agent.toml" : "./agents/lazycodex-executor.toml"
      const registration = `[agents.lazycodex-executor]\nconfig_file = "${configFile}"`
      await mkdir(join(root, "agents"))
      if (scenario !== "missing") await writeFile(file, content)
      await writeFile(configPath, `${registration}\n\n[agents.librarian]\nconfig_file = "./agents/librarian.toml"\n`)
      const agentConfigs = [
        { name: "explorer", configFile: "./agents/explorer.toml" },
        { name: "lazycodex-worker-medium", configFile: "./agents/lazycodex-worker-medium.toml" },
      ]
      if (scenario === "still bundled") agentConfigs.push({ name: "lazycodex-executor", configFile })

      // when
      await updateCodexConfig({
        configPath,
        repoRoot: root,
        marketplaceName: "sisyphuslabs",
        marketplaceSource: { sourceType: "local", source: root },
        pluginNames: ["omo"],
        agentConfigs,
      })

      // then
      const config = await readFile(configPath, "utf8")
      expect(config).not.toContain("[agents.librarian]")
      expect(config.includes(registration)).toBe(keep)
      if (keep) expect(await readFile(file, "utf8")).toBe(content)
      else await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  test.each([
    ["./agents/librarian.toml", false, false],
    ["./agents/librarian.toml", true, true],
    ["./personal/other.toml", false, true],
  ] as const)(
    "upgrade with registration %s and custom file %s retains registration: %s",
    async (path, custom, keep) => {
      const root = await mkdtemp(join(tmpdir(), "codex-retirement-"))
      try {
        const configPath = join(root, "config.toml")
        const file = join(root, "agents", "librarian.toml")
        const registration = `[agents.librarian]\nconfig_file = "${path}"`
        const personal = 'name = "librarian"\ndeveloper_instructions = "My personal researcher."\n'
        await mkdir(join(root, "agents"))
        if (custom) await writeFile(file, personal)
        await writeFile(configPath, `${registration}\n`)
        const upgrade = () =>
          updateCodexConfig({
            configPath,
            repoRoot: root,
            marketplaceName: "sisyphuslabs",
            marketplaceSource: { sourceType: "local", source: root },
            preserveMarketplaceSource: true,
            pluginNames: ["omo"],
            agentConfigs: [{ name: "explorer", configFile: "./agents/explorer.toml" }],
          })
        await upgrade()
        const first = await readFile(configPath, "utf8")
        await upgrade()
        expect(await readFile(configPath, "utf8")).toBe(first)
        expect(first.includes(registration)).toBe(keep)
        if (custom) expect(await readFile(file, "utf8")).toBe(personal)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  test("#given stale managed OMO agent sections #when updating with current agent links #then removes missing managed roles", async () => {
    // given
    const root = await mkdtemp(join(tmpdir(), "omo-codex-config-stale-agents-"))
    const configPath = join(root, "config.toml")
    await writeFile(
      configPath,
      [
        "[agents.explorer]",
        'config_file = "./agents/old-explorer.toml"',
        "",
        "[agents.metis]",
        'config_file = "./agents/metis.toml"',
        "",
        "[agents.user_custom]",
        'config_file = "./agents/user-custom.toml"',
        "",
      ].join("\n"),
    )

    // when
    await updateCodexConfig({
      configPath,
      repoRoot: "/repo/packages/omo-codex",
      marketplaceName: "sisyphuslabs",
      marketplaceSource: {
        sourceType: "git",
        source: "https://github.com/code-yeongyu/lazycodex.git",
        ref: "main",
      },
      pluginNames: ["omo"],
      agentConfigs: [{ name: "explorer", configFile: "./agents/explorer.toml" }],
    })

    // then
    const content = await readFile(configPath, "utf8")
    expect(content).toContain("[agents.explorer]")
    expect(content).toContain('config_file = "./agents/explorer.toml"')
    expect(content).not.toContain("[agents.metis]")
    expect(content).not.toContain('config_file = "./agents/metis.toml"')
    expect(content).toContain("[agents.user_custom]")
    expect(content).toContain('config_file = "./agents/user-custom.toml"')
  })
})
