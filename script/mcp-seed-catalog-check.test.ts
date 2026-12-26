import { describe, expect, it } from "bun:test"

import { checkShippedCatalogs, escapeWorkflowText } from "./mcp-seed-catalog-check.ts"
import {
  LIVE_TOOLS,
  LOOKUP_INPUT_SCHEMA,
  SHIPPED_TOOLS,
  liveWith,
  shippedFor,
} from "./mcp-seed-catalog-test-fixtures.ts"
import { startMockMcpServer } from "./mcp-seed-catalog-test-support.ts"

const REFRESH_COMMAND = "refresh it with bun script/refresh-mcp-seed-catalogs.ts"

async function checkWith(tools: unknown[], options: Parameters<typeof checkShippedCatalogs>[1] = {}) {
  const server = await startMockMcpServer({ tools })
  try {
    return await checkShippedCatalogs(shippedFor(server.url), options)
  } finally {
    await server.close()
  }
}

describe("builtin MCP seed catalog drift check", () => {
  it("#given a 200 live list equal to the shipped seed #when checked #then it passes after one MCP round", async () => {
    const server = await startMockMcpServer({ tools: LIVE_TOOLS })
    try {
      const run = await checkShippedCatalogs(shippedFor(server.url))
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("pass")
      expect(run.results[0]?.confirmedDifference).toBe(false)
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
    const run = await checkWith(liveWith("lookup", { inputSchema: reordered }))
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("pass")
  })

  it("#given a 200 live input schema change #when checked for an ordinary release #then it stops and prints the changed path and the refresh command", async () => {
    const changed = {
      ...LOOKUP_INPUT_SCHEMA,
      properties: { ...LOOKUP_INPUT_SCHEMA.properties, limit: { type: "string" } },
    }
    const run = await checkWith(liveWith("lookup", { inputSchema: changed }))
    expect(run.exitCode).toBe(1)
    expect(run.results[0]?.outcome).toBe("fail")
    expect(run.results[0]?.confirmedDifference).toBe(true)
    const text = run.output.join("\n")
    expect(text).toContain('::error::fixture: tool "lookup" inputSchema changed')
    expect(text).toContain('inputSchema.properties.limit.type: shipped "number" -> live "string"')
    expect(text).toContain(`::error::fixture: the live tool list differs from the shipped seed`)
    expect(text).toContain(REFRESH_COMMAND)
  })

  it("#given a 200 live output schema change #when checked #then it fails on the output schema", async () => {
    const run = await checkWith(
      liveWith("search", { outputSchema: { type: "object", properties: { hits: { type: "string" } } } }),
    )
    expect(run.exitCode).toBe(1)
    expect(run.output.join("\n")).toContain('tool "search" outputSchema changed')
    expect(run.output.join("\n")).toContain('outputSchema.properties.hits.type: shipped "number" -> live "string"')
  })

  it("#given a 200 live list missing a shipped tool #when checked #then it fails naming the tool", async () => {
    const run = await checkWith(LIVE_TOOLS.filter((tool) => tool.name === "search"))
    expect(run.exitCode).toBe(1)
    expect(run.output.join("\n")).toContain('tool "lookup" is in the shipped list but missing from the live list')
  })

  it("#given a 200 live list with a new tool #when checked #then it fails naming the new tool", async () => {
    const extra = { name: "extra", description: "Extra tool", inputSchema: { type: "object" } }
    const run = await checkWith([...LIVE_TOOLS, extra])
    expect(run.exitCode).toBe(1)
    expect(run.output.join("\n")).toContain('tool "extra" is in the live list but missing from the shipped list')
  })

  it("#given a 200 live description change #when checked #then it warns and passes", async () => {
    const run = await checkWith(liveWith("lookup", { description: "Look up any value" }))
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.output.join("\n")).toContain('::warning::fixture: tool "lookup" description changed')
  })

  it("#given a 200 live annotation change #when checked #then the engine does not compare it and the check passes", async () => {
    const run = await checkWith(liveWith("lookup", { annotations: { readOnlyHint: true, destructiveHint: false } }))
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("pass")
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
})

describe("emergency release policy", () => {
  it("#given a confirmed changed list #when checked for an emergency release #then it only warns and still names the refresh command", async () => {
    const run = await checkWith(
      LIVE_TOOLS.filter((tool) => tool.name === "search"),
      { emergency: true },
    )
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("warn")
    expect(run.results[0]?.confirmedDifference).toBe(true)
    expect(run.results[0]?.failures).toEqual([])
    const text = run.output.join("\n")
    expect(text).toContain('::warning::fixture: tool "lookup" is in the shipped list but missing from the live list')
    expect(text).toContain("::warning::fixture: the live tool list differs from the shipped seed")
    expect(text).toContain("emergency release: reported as a warning only")
    expect(text).toContain(REFRESH_COMMAND)
    expect(run.output.filter((line) => line.startsWith("::error::"))).toEqual([])
  })

  it("#given an equal list #when checked for an emergency release #then it passes as an ordinary release does", async () => {
    const run = await checkWith(LIVE_TOOLS, { emergency: true })
    expect(run.exitCode).toBe(0)
    expect(run.results[0]?.outcome).toBe("pass")
  })

  it.each([
    { label: "ordinary", emergency: false },
    { label: "emergency", emergency: true },
  ])(
    "#given a $label release #when the live server answers 5xx, times out or refuses #then every failure warns and passes",
    async ({ emergency }) => {
      const serverError = await startMockMcpServer({ status: 503 })
      try {
        const run = await checkShippedCatalogs(shippedFor(serverError.url), { emergency })
        expect(run.exitCode).toBe(0)
        expect(run.results[0]?.outcome).toBe("warn")
        expect(run.output.join("\n")).toContain("server error (HTTP 503)")
      } finally {
        await serverError.close()
      }

      const slow = await startMockMcpServer({ tools: LIVE_TOOLS, delayMs: 200 })
      try {
        const run = await checkShippedCatalogs(shippedFor(slow.url), { emergency, timeoutMs: 25 })
        expect(run.exitCode).toBe(0)
        expect(run.results[0]?.outcome).toBe("warn")
        expect(run.output.join("\n")).toContain("timed out after 25ms")
      } finally {
        await slow.close()
      }

      const gone = await startMockMcpServer({ tools: LIVE_TOOLS })
      const url = gone.url
      await gone.close()
      const run = await checkShippedCatalogs(shippedFor(url), { emergency, timeoutMs: 2000 })
      expect(run.exitCode).toBe(0)
      expect(run.results[0]?.outcome).toBe("warn")
      expect(run.output.join("\n")).toContain("network error")
    },
  )
})

describe("escapeWorkflowText", () => {
  it("#given server text with line breaks and command markers #when escaped #then no command can start in it", () => {
    const escaped = escapeWorkflowText("a%b\r\n::notice::c ##[group]d ###[group]e")
    expect(escaped).toBe("a%25b%0D%0A::notice::c ## [group]d ### [group]e")
  })
})
