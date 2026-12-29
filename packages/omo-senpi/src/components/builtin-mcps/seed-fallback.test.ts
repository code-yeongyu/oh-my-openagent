/// <reference types="bun-types" />

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "bun:test"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import type { ComponentLogger } from "../../extension/types"
import { createBuiltinMcpsComponent } from "./index"

interface SourceSeedCatalog {
  readonly serverVersion: string
  readonly fetchedAt: number
  readonly tools: readonly Record<string, unknown>[]
}

const seedCatalogData = JSON.parse(
  readFileSync(new URL("./seed-catalogs.generated.json", import.meta.url), "utf8"),
) as Record<"context7" | "grep_app", SourceSeedCatalog>

function shippedSeedCatalog(name: "context7" | "grep_app") {
  const entry = seedCatalogData[name]
  return { serverVersion: entry.serverVersion, fetchedAt: entry.fetchedAt, tools: entry.tools }
}

const GREP_APP_WITHOUT_SEED = {
  type: "http",
  url: "https://mcp.grep.app",
  enabled: true,
  auth: false,
  lifecycle: "lazy",
  exposure: "search",
}

const ANONYMOUS_CONTEXT7_WITHOUT_SEED = {
  type: "http",
  url: "https://mcp.context7.com/mcp",
  enabled: true,
  auth: false,
  lifecycle: "lazy",
  exposure: "search",
}

function recordingLogger(): ComponentLogger & {
  readonly entries: Array<{ level: string; message: string; details?: unknown }>
} {
  const entries: Array<{ level: string; message: string; details?: unknown }> = []
  return {
    entries,
    info(message, details) {
      entries.push({ level: "info", message, details })
    },
    warn(message, details) {
      entries.push({ level: "warn", message, details })
    },
    error(message, details) {
      entries.push({ level: "error", message, details })
    },
  }
}

function fakeContext(logger: ComponentLogger = recordingLogger()) {
  return {
    logger,
    config: { getFlag: () => undefined },
  }
}

describe("createBuiltinMcpsComponent seed catalog fallback", () => {
  it("#given a missing seed catalog file #when registered #then both servers stay declared without seedCatalog and one warning is logged", async () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omo-builtin-mcps-"))
    try {
      const logger = recordingLogger()
      const component = createBuiltinMcpsComponent({ env: {}, seedCatalogFile: join(dir, "missing.json") })
      const first = new FakeExtensionAPI()
      const second = new FakeExtensionAPI()

      // when
      await component.register(first, fakeContext(logger))
      await component.register(second, fakeContext(logger))

      // then
      const expected = [
        { name: "context7", config: ANONYMOUS_CONTEXT7_WITHOUT_SEED },
        { name: "grep_app", config: GREP_APP_WITHOUT_SEED },
      ]
      expect(first.mcpServers).toEqual(expected)
      expect(second.mcpServers).toEqual(expected)
      expect(logger.entries).toHaveLength(1)
      expect(logger.entries[0]).toMatchObject({
        level: "warn",
        message: "omo-senpi builtin-mcps declares context7 and grep_app without seed catalogs",
        details: { component: "builtin-mcps", reason: expect.stringContaining("ENOENT") },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("#given an unreadable seed catalog file #when registered #then both servers stay declared and one warning carries the reason", async () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omo-builtin-mcps-"))
    try {
      const file = join(dir, "seed-catalogs.json")
      writeFileSync(file, "{ not json")
      const logger = recordingLogger()
      const pi = new FakeExtensionAPI()

      // when
      await createBuiltinMcpsComponent({ env: {}, seedCatalogFile: file }).register(pi, fakeContext(logger))

      // then
      expect(pi.mcpServers).toEqual([
        { name: "context7", config: ANONYMOUS_CONTEXT7_WITHOUT_SEED },
        { name: "grep_app", config: GREP_APP_WITHOUT_SEED },
      ])
      expect(logger.entries).toHaveLength(1)
      expect(logger.entries[0]?.level).toBe("warn")
      const details = logger.entries[0]?.details as { reason?: unknown }
      expect(typeof details.reason).toBe("string")
      expect((details.reason as string).length).toBeGreaterThan(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("#given a partial seed catalog file #when registered #then both servers stay declared and the warning names the missing list", async () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omo-builtin-mcps-"))
    try {
      const file = join(dir, "seed-catalogs.json")
      writeFileSync(file, JSON.stringify({ context7: shippedSeedCatalog("context7") }))
      const logger = recordingLogger()
      const pi = new FakeExtensionAPI()

      // when
      await createBuiltinMcpsComponent({ env: {}, seedCatalogFile: file }).register(pi, fakeContext(logger))

      // then
      expect(pi.mcpServers).toEqual([
        { name: "context7", config: ANONYMOUS_CONTEXT7_WITHOUT_SEED },
        { name: "grep_app", config: GREP_APP_WITHOUT_SEED },
      ])
      expect(logger.entries).toHaveLength(1)
      expect(logger.entries[0]).toMatchObject({
        level: "warn",
        details: { component: "builtin-mcps", reason: 'missing "grep_app"' },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("#given a seed catalog from another version with an unknown tool field #when registered #then both servers stay declared without seedCatalog and one warning names the field", async () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omo-builtin-mcps-"))
    try {
      const file = join(dir, "mcp-seed-catalogs.json")
      const context7 = shippedSeedCatalog("context7")
      const foreignContext7 = {
        ...context7,
        tools: context7.tools.map((tool) => ({ ...tool, title: "Foreign" })),
      }
      writeFileSync(file, JSON.stringify({ context7: foreignContext7, grep_app: shippedSeedCatalog("grep_app") }))
      const logger = recordingLogger()
      const pi = new FakeExtensionAPI()

      // when
      await createBuiltinMcpsComponent({ env: {}, seedCatalogFile: file }).register(pi, fakeContext(logger))

      // then
      expect(pi.mcpServers).toEqual([
        { name: "context7", config: ANONYMOUS_CONTEXT7_WITHOUT_SEED },
        { name: "grep_app", config: GREP_APP_WITHOUT_SEED },
      ])
      expect(logger.entries).toHaveLength(1)
      expect(logger.entries[0]).toMatchObject({
        level: "warn",
        details: { component: "builtin-mcps", reason: 'context7.tools[0] has unknown field "title"' },
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
