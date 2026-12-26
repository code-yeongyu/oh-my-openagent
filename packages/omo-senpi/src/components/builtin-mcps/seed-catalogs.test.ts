/// <reference types="bun-types" />

import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { describe, expect, it } from "bun:test"

import { canonicalJson, canonicalToolList, type SeedTool } from "../../../../../script/mcp-seed-catalog.ts"
import { loadBuiltinMcpSeedCatalogs, MCP_SEED_CATALOGS_FILE, resolveBuiltinMcpSeedCatalogPath } from "./seed-catalogs"

interface ShippedEntry {
  readonly url: string
  readonly serverVersion: string
  readonly fetchedAt: number
  readonly toolListSha256: string
  readonly tools: readonly SeedTool[]
}

const SOURCE_SEED_FILE = new URL("./seed-catalogs.generated.json", import.meta.url)
const BUILT_SEED_FILE = new URL("../../../plugin/extensions/mcp-seed-catalogs.json", import.meta.url)
const shipped: Readonly<Record<string, ShippedEntry>> = JSON.parse(readFileSync(SOURCE_SEED_FILE, "utf8"))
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

  it("#given the built plugin #when the sidecar beside omo.js is compared with the source capture #then they are byte-identical", () => {
    expect(MCP_SEED_CATALOGS_FILE).toBe("mcp-seed-catalogs.json")
    expect(readFileSync(BUILT_SEED_FILE).equals(readFileSync(SOURCE_SEED_FILE))).toBe(true)
  })
})

describe("builtin-mcps seed catalog loader", () => {
  it("#given the shipped list #when loaded from the source tree #then both servers come back with only the engine's seed fields", () => {
    const loaded = loadBuiltinMcpSeedCatalogs()
    expect(loaded.ok).toBe(true)
    if (!loaded.ok) throw new Error(loaded.reason)
    expect(Object.keys(loaded.catalogs).sort()).toEqual(["context7", "grep_app"])
    for (const catalog of Object.values(loaded.catalogs)) {
      expect(Object.keys(catalog).sort()).toEqual(["fetchedAt", "serverVersion", "tools"])
    }
    expect(loaded.catalogs.context7?.tools.map((tool) => tool.name).sort()).toEqual([
      "query-docs",
      "resolve-library-id",
    ])
    expect(loaded.catalogs.grep_app?.tools.map((tool) => tool.name)).toEqual(["searchGitHub"])
  })

  it("#given a bundled and a source importer #when resolved #then the bundled one reads the sidecar beside omo.js and the source one the generated capture", () => {
    // Resolved, so that the address has a drive on Windows.
    const extensions = resolve("/plugin/extensions")
    const source = resolve("/repo/packages/omo-senpi/src/components/builtin-mcps")
    const resolvedFrom = (importer: string, bundled: boolean) =>
      resolveBuiltinMcpSeedCatalogPath({ importerUrl: pathToFileURL(importer).href, bundled })
    expect(resolvedFrom(join(extensions, "omo.js"), true)).toBe(join(extensions, "mcp-seed-catalogs.json"))
    expect(resolvedFrom(join(source, "seed-catalogs.ts"), false)).toBe(join(source, "seed-catalogs.generated.json"))
  })

  it("#given a missing file #when loaded #then the failure is reported and nothing throws", () => {
    const dir = mkdtempSync(join(tmpdir(), "omo-seed-catalogs-"))
    try {
      const loaded = loadBuiltinMcpSeedCatalogs({ filePath: join(dir, "missing.json") })
      expect(loaded.ok).toBe(false)
      if (loaded.ok) throw new Error("expected a missing-file failure")
      expect(loaded.reason).toContain("ENOENT")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("#given a corrupt or incomplete file #when loaded #then each shape problem is reported as a failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "omo-seed-catalogs-"))
    try {
      const invalid = join(dir, "invalid.json")
      writeFileSync(invalid, "{ not json")
      expect(loadBuiltinMcpSeedCatalogs({ filePath: invalid }).ok).toBe(false)

      const partial = join(dir, "partial.json")
      writeFileSync(
        partial,
        JSON.stringify({
          context7: { serverVersion: "1", fetchedAt: 1, tools: [{ name: "lookup", inputSchema: { type: "object" } }] },
        }),
      )
      const partialResult = loadBuiltinMcpSeedCatalogs({ filePath: partial })
      expect(partialResult.ok).toBe(false)
      if (partialResult.ok) throw new Error("expected a partial-file failure")
      expect(partialResult.reason).toBe('missing "grep_app"')

      const badTool = join(dir, "bad-tool.json")
      writeFileSync(
        badTool,
        JSON.stringify({
          context7: { serverVersion: "1", fetchedAt: 1, tools: [{ name: "lookup" }] },
          grep_app: { serverVersion: "1", fetchedAt: 1, tools: [{ name: "search", inputSchema: { type: "object" } }] },
        }),
      )
      const badToolResult = loadBuiltinMcpSeedCatalogs({ filePath: badTool })
      expect(badToolResult.ok).toBe(false)
      if (badToolResult.ok) throw new Error("expected a bad-tool failure")
      expect(badToolResult.reason).toContain("inputSchema must be a JSON Schema object")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("#given a valid seed from another server version #when loaded #then it is returned as-is", () => {
    const dir = mkdtempSync(join(tmpdir(), "omo-seed-catalogs-"))
    try {
      const base = loadBuiltinMcpSeedCatalogs()
      if (!base.ok) throw new Error(base.reason)
      const file = join(dir, "mcp-seed-catalogs.json")
      writeFileSync(
        file,
        JSON.stringify({
          context7: { ...base.catalogs.context7, serverVersion: "9.9.9" },
          grep_app: { ...base.catalogs.grep_app, serverVersion: "8.8.8" },
        }),
      )
      const loaded = loadBuiltinMcpSeedCatalogs({ filePath: file })
      expect(loaded.ok).toBe(true)
      if (!loaded.ok) throw new Error(loaded.reason)
      expect(loaded.catalogs.context7?.serverVersion).toBe("9.9.9")
      expect(loaded.catalogs.grep_app?.serverVersion).toBe("8.8.8")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("#given a sidecar with unknown fields or wrong field types #when loaded #then each problem is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "omo-seed-catalogs-"))
    try {
      const source = JSON.parse(readFileSync(SOURCE_SEED_FILE, "utf8")) as {
        readonly context7: { readonly tools: readonly Record<string, unknown>[] } & Record<string, unknown>
        readonly grep_app: Record<string, unknown>
      }
      const firstTool = source.context7.tools[0] ?? {}
      const cases = [
        {
          label: "an unknown server field",
          file: { context7: { ...source.context7, version: 2 }, grep_app: source.grep_app },
          reason: 'context7 has unknown field "version"',
        },
        {
          label: "a tool with an unknown field",
          file: {
            context7: { ...source.context7, tools: [{ ...firstTool, title: "Foreign" }] },
            grep_app: source.grep_app,
          },
          reason: 'context7.tools[0] has unknown field "title"',
        },
        {
          label: "a description that is not a string",
          file: {
            context7: { ...source.context7, tools: [{ ...firstTool, description: 42 }] },
            grep_app: source.grep_app,
          },
          reason: "context7.tools[0].description must be a string",
        },
        {
          label: "an outputSchema that is not a schema",
          file: {
            context7: { ...source.context7, tools: [{ ...firstTool, outputSchema: "schema" }] },
            grep_app: source.grep_app,
          },
          reason: "context7.tools[0].outputSchema must be a boolean or a JSON Schema object",
        },
        {
          label: "annotations that are not an object",
          file: {
            context7: { ...source.context7, tools: [{ ...firstTool, annotations: [] }] },
            grep_app: source.grep_app,
          },
          reason: "context7.tools[0].annotations must be an object",
        },
      ]
      for (const variant of cases) {
        const file = join(dir, "foreign.json")
        writeFileSync(file, JSON.stringify(variant.file))
        const loaded = loadBuiltinMcpSeedCatalogs({ filePath: file })
        expect(loaded.ok, variant.label).toBe(false)
        if (loaded.ok) throw new Error(`${variant.label}: expected a failure`)
        expect(loaded.reason, variant.label).toContain(variant.reason)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
