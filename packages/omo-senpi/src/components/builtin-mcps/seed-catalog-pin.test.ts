/// <reference types="bun-types" />

import { describe, expect, it } from "bun:test"

import { validateMcpServerDeclaration } from "@code-yeongyu/senpi/mcp"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentLogger } from "../../extension/types"
import { createBuiltinMcpsComponent } from "./index"

// The installed engine validates extension MCP declarations, so this file is the pin guard for the shipped
// seed catalogs: seedCatalog exists only in the engine carrying senpi#9684 (the 26 December pin). On an older
// pin the guard fails, so this change cannot merge before the pin branch. Move pins with `bun run pin-bump:senpi`.

const silentLogger: ComponentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

async function registered(
  env: Record<string, string | undefined>,
): Promise<Array<{ name: string; config: Record<string, unknown> }>> {
  const pi = new FakeExtensionAPI()
  await createBuiltinMcpsComponent({ env }).register(pi, { logger: silentLogger, config: { getFlag: () => undefined } })
  return pi.mcpServers
}

describe("builtin-mcps seed catalog pin guard", () => {
  it("#given the installed senpi #when a declaration carries seedCatalog #then the engine accepts the field", () => {
    const error = validateMcpServerDeclaration("seed-guard", {
      type: "http",
      url: "https://example.invalid/mcp",
      enabled: true,
      auth: false,
      lifecycle: "lazy",
      exposure: "search",
      seedCatalog: {
        serverVersion: "1.0.0",
        fetchedAt: 1,
        tools: [{ name: "probe", inputSchema: { type: "object" } }],
      },
    })
    if (error !== null) {
      throw new Error(
        `the installed @code-yeongyu/senpi rejects seedCatalog (${error}). This change needs the engine with senpi#9684: rebase onto the 26 December senpi pin branch and run bun run pin-bump:senpi.`,
      )
    }
  })

  it.each([
    { label: "anonymous", env: {} },
    { label: "bearer", env: { CONTEXT7_API_KEY: "ctx7sk-live-secret" } },
  ])(
    "#given the $label declarations #when the installed senpi validator runs #then both shipped seed lists pass engine validation",
    async ({ env }) => {
      const declared = await registered(env)
      const errors = declared.map(({ name, config }) => validateMcpServerDeclaration(name, config))
      expect(declared.map(({ name }) => name)).toEqual(["context7", "grep_app"])
      expect(errors).toEqual([null, null])
    },
  )
})
