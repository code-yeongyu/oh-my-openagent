import { describe, expect, it } from "bun:test"

import { fetchLiveToolList } from "./mcp-seed-catalog-live.ts"
import {
  canonicalJson,
  canonicalToolList,
  parseShippedSeedCatalogs,
  projectSeedTool,
  type SeedTool,
  type ShippedSeedCatalogs,
} from "./mcp-seed-catalog.ts"
import { startMockMcpServer } from "./mcp-seed-catalog-test-support.ts"
import { assertFreshFetchedAt, renderSeedCatalogFile } from "./refresh-mcp-seed-catalogs.ts"

const RAW_TOOLS = [
  {
    name: "lookup",
    title: "Lookup",
    description: "Look up a value",
    inputSchema: { type: "object", properties: { value: { type: "string" } } },
    annotations: { readOnlyHint: true },
    _meta: { "anthropic/alwaysLoad": true },
  },
]

describe("refresh-mcp-seed-catalogs capture", () => {
  it("#given a live MCP server #when one round is fetched #then title and _meta are dropped and the server version is read", async () => {
    const server = await startMockMcpServer({ tools: RAW_TOOLS, serverVersion: "4.9.19" })
    try {
      const live = await fetchLiveToolList(server.url)
      expect(live.kind).toBe("ok")
      if (live.kind !== "ok") throw new Error("expected an ok live fetch")
      expect(live.serverVersion).toBe("4.9.19")
      expect(live.tools).toEqual([
        {
          name: "lookup",
          description: "Look up a value",
          inputSchema: { type: "object", properties: { value: { type: "string" } } },
          annotations: { readOnlyHint: true },
        },
      ])
      expect(server.methods()).toEqual(["initialize", "notifications/initialized", "tools/list"])
      expect(server.requests()).toBe(3)
    } finally {
      await server.close()
    }
  })

  it("#given a live MCP server that answers with SSE #when fetched #then the tool list is parsed", async () => {
    const server = await startMockMcpServer({ tools: RAW_TOOLS, sse: true })
    try {
      const live = await fetchLiveToolList(server.url)
      expect(live.kind).toBe("ok")
      if (live.kind !== "ok") throw new Error("expected an ok live fetch")
      expect(live.tools.map((tool) => tool.name)).toEqual(["lookup"])
    } finally {
      await server.close()
    }
  })

  it("#given a 429 from the live server #when fetched #then the capture stops with a rate-limit warning", async () => {
    const server = await startMockMcpServer({ status: 429 })
    try {
      const live = await fetchLiveToolList(server.url)
      expect(live.kind).toBe("warning")
      if (live.kind !== "warning") throw new Error("expected a warning")
      expect(live.httpStatus).toBe(429)
      expect(live.reason).toContain("rate limited (HTTP 429)")
    } finally {
      await server.close()
    }
  })

  it("#given a live server that times out #when fetched #then the capture stops with a timeout warning", async () => {
    const server = await startMockMcpServer({ tools: RAW_TOOLS, delayMs: 200 })
    try {
      const live = await fetchLiveToolList(server.url, { timeoutMs: 25 })
      expect(live.kind).toBe("warning")
      if (live.kind !== "warning") throw new Error("expected a warning")
      expect(live.reason).toContain("timed out after 25ms")
    } finally {
      await server.close()
    }
  })
})

describe("refresh-mcp-seed-catalogs generated file", () => {
  const now = Date.UTC(2026, 11, 25, 4, 0, 0)
  const tools: SeedTool[] = [
    { name: "lookup", description: "Look up a value", inputSchema: { type: "object" } },
    { name: "search", description: "Search values", inputSchema: { type: "object" } },
  ]

  it("#given a capture at the current time #when rendered #then the file carries the hash and parses again", () => {
    const text = renderSeedCatalogFile(
      [
        {
          name: "fixture",
          url: "https://example.invalid/mcp",
          serverVersion: "1.0.0",
          fetchedAt: now,
          tools,
        },
      ],
      now,
    )
    const parsed: ShippedSeedCatalogs = parseShippedSeedCatalogs(text, "test")
    expect(parsed.fixture?.fetchedAt).toBe(now)
    expect(parsed.fixture?.toolListSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(text.endsWith("\n")).toBe(true)
  })

  it("#given a fetchedAt after now #when rendered #then the refresh refuses to write a future date", () => {
    expect(() =>
      renderSeedCatalogFile(
        [
          {
            name: "fixture",
            url: "https://example.invalid/mcp",
            serverVersion: "1.0.0",
            fetchedAt: now + 1,
            tools,
          },
        ],
        now,
      ),
    ).toThrow("refusing to write a fetchedAt in the future")
    expect(() => assertFreshFetchedAt("fixture", now + 1, now)).toThrow("never beats a saved list")
  })

  it("#given a live list with no tools #when rendered #then it refuses an empty seed", () => {
    expect(() =>
      renderSeedCatalogFile(
        [{ name: "fixture", url: "https://example.invalid/mcp", serverVersion: "1.0.0", fetchedAt: now, tools: [] }],
        now,
      ),
    ).toThrow("the live list has no tools")
  })

  it("#given a tool missing its input schema #when projected #then it is refused", () => {
    expect(() => projectSeedTool({ name: "broken" })).toThrow("inputSchema must be a JSON Schema object")
    expect(() => projectSeedTool({ name: " ", inputSchema: { type: "object" } })).toThrow("tool name must not be blank")
  })

  it("#given schema keys in another order #when canonicalized #then the list hash does not change", () => {
    const reordered: SeedTool[] = [
      { name: "lookup", inputSchema: { properties: { a: { type: "string" } }, type: "object" } },
      { name: "search", inputSchema: { type: "object" } },
    ]
    const plain: SeedTool[] = [
      { name: "lookup", inputSchema: { type: "object", properties: { a: { type: "string" } } } },
      { name: "search", inputSchema: { type: "object" } },
    ]
    expect(canonicalJson(reordered[0]?.inputSchema)).toBe(canonicalJson(plain[0]?.inputSchema))
    expect(canonicalToolList(reordered)).toBe(canonicalToolList(plain))
    expect(canonicalToolList([...plain].reverse())).toBe(canonicalToolList(plain))
  })
})
