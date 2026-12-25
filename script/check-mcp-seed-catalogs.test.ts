import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "bun:test"

import { parseSeedCheckArgs } from "./check-mcp-seed-catalogs.ts"
import { checkShippedCatalogs, runSeedCatalogCheck } from "./mcp-seed-catalog-check.ts"
import {
  parseShippedSeedCatalogs,
  toolListSha256,
  type SeedTool,
  type ShippedSeedCatalogs,
} from "./mcp-seed-catalog.ts"
import { startMockMcpServer } from "./mcp-seed-catalog-test-support.ts"

const LOOKUP_INPUT_SCHEMA = {
  type: "object",
  properties: { value: { type: "string" }, limit: { type: "number" } },
  required: ["value"],
}
const SEARCH_INPUT_SCHEMA = {
  type: "object",
  properties: { query: { type: "string" } },
  required: ["query"],
}
const SEARCH_OUTPUT_SCHEMA = {
  type: "object",
  properties: { hits: { type: "number" } },
}

const SHIPPED_TOOLS: SeedTool[] = [
  {
    name: "lookup",
    description: "Look up a value",
    inputSchema: LOOKUP_INPUT_SCHEMA,
    annotations: { readOnlyHint: true },
  },
  {
    name: "search",
    description: "Search values",
    inputSchema: SEARCH_INPUT_SCHEMA,
    outputSchema: SEARCH_OUTPUT_SCHEMA,
  },
]

// Live tools carry title and _meta too; the projection drops them before comparing.
const LIVE_TOOLS = [
  {
    name: "lookup",
    title: "Lookup",
    description: "Look up a value",
    inputSchema: LOOKUP_INPUT_SCHEMA,
    annotations: { readOnlyHint: true },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: "search",
    description: "Search values",
    inputSchema: SEARCH_INPUT_SCHEMA,
    outputSchema: SEARCH_OUTPUT_SCHEMA,
  },
]

function shippedFor(
  url: string,
  tools: readonly SeedTool[] = SHIPPED_TOOLS,
  overrides: { readonly serverVersion?: string; readonly fetchedAt?: number } = {},
): ShippedSeedCatalogs {
  return {
    fixture: {
      url,
      serverVersion: overrides.serverVersion ?? "1.0.0",
      fetchedAt: overrides.fetchedAt ?? Date.now() - 60_000,
      toolListSha256: toolListSha256(tools),
      tools,
    },
  }
}

function liveWith(name: string, patch: Record<string, unknown>): unknown[] {
  return LIVE_TOOLS.map((tool) => (tool.name === name ? { ...tool, ...patch } : tool))
}

describe("builtin MCP seed catalog drift check", () => {
  it("#given a 200 live list equal to the shipped seed #when checked #then it passes after one MCP round", async () => {
    const server = await startMockMcpServer({ tools: LIVE_TOOLS })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("pass")
      expect(run.results[0]?.failures).toEqual([])
      expect(run.output.join("\n")).toContain("::notice::fixture: live tool list matches the shipped seed")
      expect(server.methods()).toEqual(["initialize", "notifications/initialized", "tools/list"])
      expect(server.requests()).toBe(3)
    } finally {
      await server.close()
    }
  })

  it("#given a 200 live list with reordered schema keys #when checked #then it still passes", async () => {
    const reordered = {
      required: LOOKUP_INPUT_SCHEMA.required,
      properties: { limit: LOOKUP_INPUT_SCHEMA.properties.limit, value: LOOKUP_INPUT_SCHEMA.properties.value },
      type: LOOKUP_INPUT_SCHEMA.type,
    }
    const server = await startMockMcpServer({ tools: liveWith("lookup", { inputSchema: reordered }) })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("pass")
    } finally {
      await server.close()
    }
  })

  it("#given a 200 live input schema change #when checked #then it fails and prints the changed path", async () => {
    const changed = {
      ...LOOKUP_INPUT_SCHEMA,
      properties: { ...LOOKUP_INPUT_SCHEMA.properties, limit: { type: "string" } },
    }
    const server = await startMockMcpServer({ tools: liveWith("lookup", { inputSchema: changed }) })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(1)
      expect(run.results[0]?.outcome).toBe("fail")
      const text = run.output.join("\n")
      expect(text).toContain('tool "lookup" inputSchema changed')
      expect(text).toContain('inputSchema.properties.limit.type: shipped "number" -> live "string"')
    } finally {
      await server.close()
    }
  })

  it("#given a 200 live output schema change #when checked #then it fails on the output schema", async () => {
    const changed = { type: "object", properties: { hits: { type: "string" } } }
    const server = await startMockMcpServer({ tools: liveWith("search", { outputSchema: changed }) })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(1)
      expect(run.output.join("\n")).toContain('tool "search" outputSchema changed')
      expect(run.output.join("\n")).toContain('outputSchema.properties.hits.type: shipped "number" -> live "string"')
    } finally {
      await server.close()
    }
  })

  it("#given a 200 live list missing a shipped tool #when checked #then it fails naming the tool", async () => {
    const server = await startMockMcpServer({ tools: LIVE_TOOLS.filter((tool) => tool.name === "search") })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(1)
      expect(run.output.join("\n")).toContain('tool "lookup" is in the shipped list but missing from the live list')
    } finally {
      await server.close()
    }
  })

  it("#given a 200 live list with a new tool #when checked #then it fails naming the new tool", async () => {
    const extra = { name: "extra", description: "Extra tool", inputSchema: { type: "object" } }
    const server = await startMockMcpServer({ tools: [...LIVE_TOOLS, extra] })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(1)
      expect(run.output.join("\n")).toContain('tool "extra" is in the live list but missing from the shipped list')
    } finally {
      await server.close()
    }
  })

  it("#given a 200 live description change #when checked #then it warns and passes", async () => {
    const server = await startMockMcpServer({ tools: liveWith("lookup", { description: "Look up any value" }) })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("warn")
      expect(run.output.join("\n")).toContain('::warning::fixture: tool "lookup" description changed')
    } finally {
      await server.close()
    }
  })

  it("#given a 200 live annotation change #when checked #then the engine does not compare it and the check passes", async () => {
    const server = await startMockMcpServer({
      tools: liveWith("lookup", { annotations: { readOnlyHint: true, destructiveHint: false } }),
    })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("pass")
    } finally {
      await server.close()
    }
  })

  it("#given a 200 live serverVersion change with an equal list #when checked #then it warns and passes", async () => {
    const server = await startMockMcpServer({ tools: LIVE_TOOLS, serverVersion: "1.1.0" })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("warn")
      expect(run.output.join("\n")).toContain("::warning::fixture: serverVersion changed: shipped 1.0.0 -> live 1.1.0")
    } finally {
      await server.close()
    }
  })

  it("#given a future-dated shipped seed #when checked #then it warns and passes", async () => {
    const fixedNow = Date.UTC(2026, 11, 25, 4, 0, 0)
    const server = await startMockMcpServer({ tools: LIVE_TOOLS })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url, SHIPPED_TOOLS, { fetchedAt: fixedNow + 60_000 }), {
        now: () => fixedNow,
      })
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("warn")
      expect(run.output.join("\n")).toContain("is in the future")
    } finally {
      await server.close()
    }
  })

  it("#given a 429 from the live server #when checked #then it warns and passes", async () => {
    const server = await startMockMcpServer({ status: 429 })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("warn")
      expect(run.output.join("\n")).toContain("::warning::fixture: live check did not get a confirmed tool list")
      expect(run.output.join("\n")).toContain("rate limited (HTTP 429)")
    } finally {
      await server.close()
    }
  })

  it.each([500, 503])("#given a %i from the live server #when checked #then it warns and passes", async (status) => {
    const server = await startMockMcpServer({ status })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("warn")
      expect(run.output.join("\n")).toContain(`server error (HTTP ${status})`)
    } finally {
      await server.close()
    }
  })

  it("#given a 429 only on tools/list #when checked #then it warns and passes", async () => {
    const server = await startMockMcpServer({ tools: LIVE_TOOLS, toolListStatus: 429 })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(0)
      expect(run.output.join("\n")).toContain("tools/list: rate limited (HTTP 429)")
    } finally {
      await server.close()
    }
  })

  it("#given a live server that times out #when checked #then it warns and passes", async () => {
    const server = await startMockMcpServer({ tools: LIVE_TOOLS, delayMs: 200 })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url), { timeoutMs: 25 })
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("warn")
      expect(run.output.join("\n")).toContain("timed out after 25ms")
    } finally {
      await server.close()
    }
  })

  it("#given a live server that refuses connections #when checked #then it warns and passes", async () => {
    const server = await startMockMcpServer({ tools: LIVE_TOOLS })
    const url = server.url
    await server.close()
    const run = await checkShippedCatalogs(shippedFor(url), { timeoutMs: 2000 })
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.output.join("\n")).toContain("network error")
  })

  it("#given a 200 response that is not a JSON-RPC tool list #when checked #then it warns and passes", async () => {
    const server = await startMockMcpServer({ rawToolListBody: "<html>upstream proxy page</html>" })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("warn")
      expect(run.output.join("\n")).toContain("HTTP 200 tools/list response carried no tools array")
    } finally {
      await server.close()
    }
  })

  it("#given a 200 tools/list JSON-RPC error #when checked #then it warns and passes", async () => {
    const server = await startMockMcpServer({
      rawToolListBody: JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32000, message: "upstream busy" } }),
    })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("warn")
      expect(run.output.join("\n")).toContain("upstream busy")
    } finally {
      await server.close()
    }
  })
})

describe("shipped seed catalog file parsing", () => {
  const validEntry = () => ({
    fixture: {
      url: "https://example.invalid/mcp",
      serverVersion: "1.0.0",
      fetchedAt: 1_700_000_000_000,
      toolListSha256: toolListSha256(SHIPPED_TOOLS),
      tools: SHIPPED_TOOLS,
    },
  })

  it("#given a valid shipped file #when parsed #then the catalogs come back keyed by server", () => {
    const parsed = parseShippedSeedCatalogs(JSON.stringify(validEntry()), "test")
    expect(parsed.fixture?.tools.map((tool) => tool.name)).toEqual(["lookup", "search"])
  })

  it("#given a tool with an unknown field #when parsed #then it is refused", () => {
    const entry = validEntry()
    const bad = {
      ...entry,
      fixture: { ...entry.fixture, tools: [{ ...SHIPPED_TOOLS[0], title: "Lookup" }] },
    }
    expect(() => parseShippedSeedCatalogs(JSON.stringify(bad), "test")).toThrow('has unknown field "title"')
  })

  it("#given a stale toolListSha256 #when parsed #then it is refused", () => {
    const entry = validEntry()
    const bad = { ...entry, fixture: { ...entry.fixture, toolListSha256: "0".repeat(64) } }
    expect(() => parseShippedSeedCatalogs(JSON.stringify(bad), "test")).toThrow("toolListSha256")
  })

  it("#given duplicate tool names #when parsed #then it is refused", () => {
    const entry = validEntry()
    const duplicate = SHIPPED_TOOLS[0]
    if (duplicate === undefined) throw new Error("fixture missing")
    const bad = { ...entry, fixture: { ...entry.fixture, tools: [duplicate, duplicate] } }
    expect(() => parseShippedSeedCatalogs(JSON.stringify(bad), "test")).toThrow("duplicate tool name")
  })
})

describe("release source without shipped seed catalogs", () => {
  const withRepository = async (check: (repoRoot: string) => Promise<void>): Promise<void> => {
    const repoRoot = mkdtempSync(join(tmpdir(), "seed-catalog-source-"))
    try {
      const git = (...args: string[]) => execFileSync("git", ["-C", repoRoot, ...args], { stdio: "ignore" })
      git("init", "-q")
      writeFileSync(join(repoRoot, "README.md"), "before the seed catalogs\n")
      git("add", "README.md")
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-q",
        "--no-verify",
        "-m",
        "before",
      )
      await check(repoRoot)
    } finally {
      rmSync(repoRoot, { recursive: true, force: true })
    }
  }

  it("#given a source from before the seed catalogs #when checked #then it passes and says there is nothing to compare", async () => {
    await withRepository(async (repoRoot) => {
      const run = await runSeedCatalogCheck({ sourceRef: "HEAD", repoRoot })
      expect(run.exitCode).toBe(0)
      expect(run.results).toEqual([])
      expect(run.output).toHaveLength(1)
    })
  })

  it("#given a source commit that is not there #when checked #then it fails instead of passing unchecked", async () => {
    await withRepository(async (repoRoot) => {
      await expect(runSeedCatalogCheck({ sourceRef: "0".repeat(40), repoRoot })).rejects.toThrow("fetch that commit")
    })
  })
})

describe("check-mcp-seed-catalogs CLI arguments", () => {
  it("#given --source and --timeout-ms #when parsed #then both values are returned", () => {
    expect(parseSeedCheckArgs(["--source", "origin/dev", "--timeout-ms", "2500"])).toEqual({
      sourceRef: "origin/dev",
      timeoutMs: 2500,
    })
  })

  it("#given an unknown argument #when parsed #then it throws", () => {
    expect(() => parseSeedCheckArgs(["--bogus"])).toThrow("unknown argument")
  })

  it("#given --source without a value #when parsed #then it throws", () => {
    expect(() => parseSeedCheckArgs(["--source"])).toThrow("--source needs a git ref")
  })
})
