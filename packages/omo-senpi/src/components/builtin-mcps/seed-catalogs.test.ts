/// <reference types="bun-types" />

import { createHash } from "node:crypto"
import { describe, expect, it } from "bun:test"

import { canonicalJson, canonicalToolList, type SeedTool } from "../../../../../script/mcp-seed-catalog.ts"
import seedCatalogData from "./seed-catalogs.generated.json"

interface ShippedEntry {
  readonly url: string
  readonly serverVersion: string
  readonly fetchedAt: number
  readonly toolListSha256: string
  readonly tools: readonly SeedTool[]
}

const shipped: Readonly<Record<string, ShippedEntry>> = seedCatalogData
const ALLOWED_TOOL_FIELDS = ["annotations", "description", "inputSchema", "name", "outputSchema"]

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

describe("builtin-mcps shipped seed catalogs", () => {
  it("#given the generated data file #when read #then it ships the captured context7 and grep_app servers", () => {
    expect(Object.keys(shipped).sort()).toEqual(["context7", "grep_app"])
    expect(shipped.context7?.url).toBe("https://mcp.context7.com/mcp")
    expect(shipped.grep_app?.url).toBe("https://mcp.grep.app")
    expect(shipped.context7?.tools.map((tool) => tool.name).sort()).toEqual(["query-docs", "resolve-library-id"])
    expect(shipped.grep_app?.tools.map((tool) => tool.name)).toEqual(["searchGitHub"])
  })

  it("#given every shipped server #when its metadata is read #then version and capture time are valid and not in the future", () => {
    const now = Date.now()
    for (const [name, entry] of Object.entries(shipped)) {
      expect(entry.serverVersion.trim().length, `${name}.serverVersion`).toBeGreaterThan(0)
      expect(Number.isFinite(entry.fetchedAt) && entry.fetchedAt > 0, `${name}.fetchedAt`).toBe(true)
      expect(entry.fetchedAt, `${name}.fetchedAt must not be in the future`).toBeLessThanOrEqual(now)
    }
  })

  it("#given every shipped tool #when its fields are read #then only the engine's seed fields are present", () => {
    for (const [name, entry] of Object.entries(shipped)) {
      const seen = new Set<string>()
      for (const tool of entry.tools) {
        for (const key of Object.keys(tool)) {
          expect(ALLOWED_TOOL_FIELDS, `${name}/${tool.name} field ${key}`).toContain(key)
        }
        expect(tool.name.trim().length, `${name} tool name`).toBeGreaterThan(0)
        expect(seen.has(tool.name), `${name} duplicate tool ${tool.name}`).toBe(false)
        seen.add(tool.name)
        expect(typeof tool.inputSchema, `${name}/${tool.name} inputSchema`).toBe("object")
      }
    }
  })

  it("#given the recorded hash #when the canonical list is hashed again #then the shipped toolbar digest matches", () => {
    for (const [name, entry] of Object.entries(shipped)) {
      expect(sha256(canonicalToolList(entry.tools)), `${name} toolListSha256`).toBe(entry.toolListSha256)
      expect(entry.toolListSha256).toBe(
        sha256(canonicalJson([...entry.tools].sort((a, b) => (a.name < b.name ? -1 : 1)))),
      )
    }
  })
})
