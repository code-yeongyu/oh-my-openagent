/// <reference path="../../../../bun-test.d.ts" />
/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { updateCodexConfig } from "./codex-config-toml"

type TomlTable = Record<string, unknown>

const tempRoots: string[] = []

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function writeOmoConfig(input: string): Promise<{ readonly output: string; readonly parsed: TomlTable }> {
  const root = await mkdtemp(join(tmpdir(), "omo-codex-plugin-mcp-toml-"))
  tempRoots.push(root)
  const configPath = join(root, "config.toml")
  Bun.TOML.parse(input)
  await writeFile(configPath, input)
  await updateCodexConfig({
    configPath,
    repoRoot: "/repo/packages/omo-codex",
    marketplaceName: "sisyphuslabs",
    marketplaceSource: { sourceType: "local", source: "/repo/packages/omo-codex/cache/sisyphuslabs" },
    pluginNames: ["omo"],
    platform: "linux",
  })
  const output = await readFile(configPath, "utf8")
  return { output, parsed: Bun.TOML.parse(output) as TomlTable }
}

function omoMcpServers(parsed: TomlTable): TomlTable {
  const plugins = parsed.plugins as TomlTable
  return (plugins["omo@sisyphuslabs"] as TomlTable).mcp_servers as TomlTable
}

describe("codex-config plugin MCP policy TOML shapes (#16581)", () => {
  test("#given issue config with dotted mcp_servers key #when installing #then output parses and edits the dotted key in place", async () => {
    // given
    const input = ['[plugins."omo@sisyphuslabs"]', "enabled = true", "mcp_servers.context7.enabled = false", ""].join(
      "\n",
    )

    // when
    const { output, parsed } = await writeOmoConfig(input)

    // then
    expect(output).not.toContain('[plugins."omo@sisyphuslabs".mcp_servers.context7]')
    expect(output).not.toContain('[plugins."omo@sisyphuslabs".mcp_servers.git_bash]')
    expect(omoMcpServers(parsed)).toEqual({ context7: { enabled: true }, git_bash: { enabled: false } })
  })

  test("#given dotted keys for other MCP settings #when installing #then user keys and comments survive and policy keys stay dotted", async () => {
    // given
    const input = [
      "# user header comment",
      '[plugins."omo@sisyphuslabs"]',
      "enabled = true",
      "mcp_servers.lsp.enabled = true # keep lsp",
      "mcp_servers.context7.startup_timeout_sec = 30",
      "",
    ].join("\n")

    // when
    const { output, parsed } = await writeOmoConfig(input)

    // then
    expect(output).toContain("# user header comment")
    expect(output).toContain("mcp_servers.lsp.enabled = true # keep lsp")
    expect(omoMcpServers(parsed)).toEqual({
      lsp: { enabled: true },
      context7: { startup_timeout_sec: 30, enabled: true },
      git_bash: { enabled: false },
    })
  })

  test("#given inline-table mcp_servers #when installing #then output parses with user entries and policy entries in the inline table", async () => {
    // given
    const input = [
      '[plugins."omo@sisyphuslabs"]',
      "enabled = true",
      "mcp_servers = { lsp = { enabled = true } } # inline",
      "",
    ].join("\n")

    // when
    const { output, parsed } = await writeOmoConfig(input)

    // then
    expect(output).toContain("# inline")
    expect(output).not.toContain('[plugins."omo@sisyphuslabs".mcp_servers.')
    expect(omoMcpServers(parsed)).toEqual({
      lsp: { enabled: true },
      context7: { enabled: true },
      git_bash: { enabled: false },
    })
  })

  test("#given inline-table entry the user already set #when installing #then that entry is left exactly as written", async () => {
    // given
    const input = ['[plugins."omo@sisyphuslabs"]', "mcp_servers = { context7 = { enabled = false } }", ""].join("\n")

    // when
    const { output, parsed } = await writeOmoConfig(input)

    // then
    expect(output).toContain("context7 = { enabled = false }")
    expect(omoMcpServers(parsed)).toEqual({ context7: { enabled: false }, git_bash: { enabled: false } })
  })

  for (const assignment of [
    "mcp_servers.context7 = { enabled = false }",
    "'mcp_servers'.'context7' = { enabled = false }",
    '"mcp_servers"."context7" = { enabled = false }',
    "mcp_servers = { 'context7' = { enabled = false } }",
    "'mcp_servers' = { context7 = { enabled = false } }",
    "'mcp_servers' = { 'context7' = { enabled = false } }",
  ]) {
    test(`#given ${assignment} #when installing #then preserves the inline server and emits valid TOML`, async () => {
      // given
      const input = ['[plugins."omo@sisyphuslabs"]', `${assignment} # keep user choice`, ""].join("\n")

      // when
      const { output, parsed } = await writeOmoConfig(input)

      // then
      expect(output).toContain("# keep user choice")
      expect(omoMcpServers(parsed)).toEqual({ context7: { enabled: false }, git_bash: { enabled: false } })
    })
  }

  test("#given literal-quoted outer inline table #when installing #then preserves unrelated entries", async () => {
    // given
    const input = ['[plugins."omo@sisyphuslabs"]', "'mcp_servers' = { lsp = { enabled = true } } # keep lsp", ""].join(
      "\n",
    )

    // when
    const { output, parsed } = await writeOmoConfig(input)

    // then
    expect(output).toContain("# keep lsp")
    expect(omoMcpServers(parsed)).toEqual({
      lsp: { enabled: true },
      context7: { enabled: true },
      git_bash: { enabled: false },
    })
  })

  test("#given nested [mcp_servers.x] tables #when installing #then the existing tables are updated without duplicates", async () => {
    // given
    const input = [
      '[plugins."omo@sisyphuslabs"]',
      "enabled = true",
      "",
      '[plugins."omo@sisyphuslabs".mcp_servers.context7]',
      "enabled = false",
      "startup_timeout_sec = 30",
      "",
    ].join("\n")

    // when
    const { output, parsed } = await writeOmoConfig(input)

    // then
    expect(output.match(/mcp_servers\.context7\]/g)?.length).toBe(1)
    expect(omoMcpServers(parsed)).toEqual({
      context7: { enabled: true, startup_timeout_sec: 30 },
      git_bash: { enabled: false },
    })
  })

  test("#given unrelated user config #when installing #then the parsed output equals the input plus our additions", async () => {
    // given
    const input = [
      'model = "gpt-6.2-astra"',
      "tools.web_search = true",
      "",
      "[mcp_servers.github]",
      'command = "gh-mcp"',
      'env = { GH_HOST = "github.com" }',
      "",
      '[plugins."omo@sisyphuslabs"]',
      "enabled = true",
      "mcp_servers = { lsp = { enabled = true } }",
      "",
    ].join("\n")
    const before = Bun.TOML.parse(input) as TomlTable

    // when
    const { parsed } = await writeOmoConfig(input)

    // then
    expect(parsed.tools).toEqual(before.tools)
    expect(parsed.mcp_servers).toEqual(before.mcp_servers)
    expect(omoMcpServers(parsed)).toEqual({
      lsp: { enabled: true },
      context7: { enabled: true },
      git_bash: { enabled: false },
    })
  })
})
