import { describe, expect, it } from "bun:test"

import { checkShippedCatalogs } from "./mcp-seed-catalog-check.ts"
import { LIVE_TOOLS, shippedFor } from "./mcp-seed-catalog-test-fixtures.ts"
import { startMockMcpServer, type MockMcpOptions } from "./mcp-seed-catalog-test-support.ts"

async function checkAgainst(options: MockMcpOptions, checkOptions: Parameters<typeof checkShippedCatalogs>[1] = {}) {
  const server = await startMockMcpServer(options)
  try {
    const run = await checkShippedCatalogs(shippedFor(server.url), checkOptions)
    return { run, requests: server.requests(), methods: server.methods(), cursors: server.cursors() }
  } finally {
    await server.close()
  }
}

describe("builtin MCP seed catalog live fetch", () => {
  it("#given a 429 from the live server #when checked #then it warns and passes", async () => {
    const { run } = await checkAgainst({ status: 429 })
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.output.join("\n")).toContain("::warning::fixture: live check did not get a confirmed tool list")
    expect(run.output.join("\n")).toContain("rate limited (HTTP 429)")
  })

  it.each([500, 503])("#given a %i from the live server #when checked #then it warns and passes", async (status) => {
    const { run } = await checkAgainst({ status })
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.output.join("\n")).toContain(`server error (HTTP ${status})`)
  })

  it("#given a 429 only on tools/list #when checked #then it warns and passes", async () => {
    const { run } = await checkAgainst({ tools: LIVE_TOOLS, toolListStatus: 429 })
    expect(run.exitCode).toBe(0)
    expect(run.output.join("\n")).toContain("tools/list: rate limited (HTTP 429)")
  })

  it("#given a live server that times out #when checked #then it warns and passes", async () => {
    const { run } = await checkAgainst({ tools: LIVE_TOOLS, delayMs: 200 }, { timeoutMs: 25 })
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.output.join("\n")).toContain("timed out after 25ms")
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
    const { run } = await checkAgainst({ rawToolListBody: "<html>upstream proxy page</html>" })
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.output.join("\n")).toContain("HTTP 200 tools/list response carried no tools array")
  })

  it("#given a 200 tools/list JSON-RPC error #when checked #then it warns and passes", async () => {
    const { run } = await checkAgainst({
      rawToolListBody: JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32000, message: "upstream busy" } }),
    })
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.output.join("\n")).toContain("upstream busy")
  })

  it("#given a list spread over pages #when checked #then every page is read and the whole list is compared", async () => {
    const { run, cursors, requests } = await checkAgainst({
      toolListPages: (cursor) => {
        if (cursor === undefined) return { tools: [LIVE_TOOLS[0]], nextCursor: "page-2" }
        if (cursor === "page-2") return { tools: [LIVE_TOOLS[1]], nextCursor: "page-3" }
        return { tools: [] }
      },
    })
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("pass")
    expect(cursors).toEqual([undefined, "page-2", "page-3"])
    expect(requests).toBe(5)
  })

  it("#given a repeated nextCursor #when checked #then the list is not confirmed and warns instead of naming a missing tool", async () => {
    const { run, cursors } = await checkAgainst({
      toolListPages: (cursor) => {
        if (cursor === undefined) return { tools: [LIVE_TOOLS[0]], nextCursor: "loop" }
        return { tools: [LIVE_TOOLS[1]], nextCursor: "loop" }
      },
    })
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.results[0]?.confirmedDifference).toBe(false)
    const text = run.output.join("\n")
    expect(text).toContain("repeated nextCursor")
    expect(text).toContain("not confirmed")
    expect(text).not.toContain("missing from the live list")
    expect(cursors).toEqual([undefined, "loop"])
  })

  it("#given an endless chain of new cursors #when checked #then pagination stops at the page bound as not confirmed", async () => {
    const { run, cursors, requests } = await checkAgainst(
      {
        toolListPages: (_cursor, pageIndex) => ({
          tools: pageIndex === 0 ? [LIVE_TOOLS[0]] : [],
          nextCursor: `cursor-${pageIndex + 1}`,
        }),
      },
      { maxPages: 3 },
    )
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.results[0]?.confirmedDifference).toBe(false)
    const text = run.output.join("\n")
    expect(text).toContain("did not finish within 3 pages")
    expect(text).toContain("not confirmed")
    expect(cursors).toEqual([undefined, "cursor-1", "cursor-2"])
    expect(requests).toBe(5)
  })

  it("#given a 200 empty list #when checked #then it is not confirmed and warns instead of reporting tools missing", async () => {
    const { run } = await checkAgainst({ tools: [] })
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.results[0]?.confirmedDifference).toBe(false)
    const text = run.output.join("\n")
    expect(text).toContain("empty tool list")
    expect(text).toContain("not confirmed")
    expect(text).not.toContain("missing from the live list")
  })

  it("#given a non-string nextCursor #when checked #then the paginated list is not confirmed", async () => {
    const { run } = await checkAgainst({
      toolListPages: () => ({ tools: LIVE_TOOLS, nextCursor: 42 }),
    })
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.output.join("\n")).toContain("non-string nextCursor")
  })

  it("#given a tool name repeated across pages #when checked #then the list is not confirmed", async () => {
    const { run } = await checkAgainst({
      toolListPages: (cursor) => {
        if (cursor === undefined) return { tools: [LIVE_TOOLS[0]], nextCursor: "page-2" }
        return { tools: [LIVE_TOOLS[0], LIVE_TOOLS[1]] }
      },
    })
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.output.join("\n")).toContain("duplicate tool name")
  })
})
