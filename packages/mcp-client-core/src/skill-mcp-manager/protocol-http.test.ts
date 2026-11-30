import { expect, test } from "bun:test"
import { SkillMcpManager } from "./manager"
import { ModernParameterHeaders, ParameterHeaderValidationError } from "./parameter-headers"
import { createProtocolHttpFetch } from "./protocol-http-fetch"

test("default skill HTTP client sends modern routing headers and terminates input-required operations", async () => {
  const requests: { method: string; headers: Headers; params?: Record<string, unknown> }[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const message = (await request.json()) as {
        id: number | string
        method: string
        params?: Record<string, unknown>
      }
      requests.push({ ...message, headers: request.headers })
      const result =
        message.method === "server/discover"
          ? { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {}, resources: {} } }
          : message.method === "tools/list"
            ? { resultType: "complete", tools: [] }
            : message.method === "resources/read"
              ? { resultType: "complete", contents: [] }
              : { resultType: "input_required", inputRequests: {}, requestState: "opaque" }
      return Response.json({ jsonrpc: "2.0", id: message.id, result })
    },
  })
  const manager = new SkillMcpManager()
  const info = { serverName: "modern", skillName: "test", sessionID: "http" }
  const context = { skillName: "test", config: { url: server.url.href } }
  try {
    expect(await manager.listTools(info, context)).toEqual([])
    expect(await manager.readResource(info, context, "file:///example")).toEqual([])
    await expect(manager.callTool(info, context, " \uC774\uB984 ", {})).rejects.toThrow("operation was terminated")
    expect(requests.map((request) => request.method)).toEqual([
      "server/discover",
      "tools/list",
      "resources/read",
      "tools/call",
    ])
    for (const request of requests) {
      expect(request.headers.get("MCP-Protocol-Version")).toBe("2026-07-28")
      expect(request.headers.get("Mcp-Method")).toBe(request.method)
      expect(request.headers.has("Mcp-Session-Id")).toBe(false)
      expect(request.params?._meta).toMatchObject({
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "skill-mcp-test-modern", version: "1.0.0" },
      })
    }
    expect(requests[2]?.headers.get("Mcp-Name")).toBe("file:///example")
    expect(requests[3]?.headers.get("Mcp-Name")).toBe(`=?base64?${Buffer.from(" \uC774\uB984 ").toString("base64")}?=`)
  } finally {
    await manager.disconnectAll()
    await server.stop(true)
  }
})

test("HTTP 400 UnsupportedProtocolVersion falls back to legacy initialization", async () => {
  const methods: string[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.method === "GET") return new Response(null, { status: 405 })
      const message = (await request.json()) as {
        id: number | string
        method: string
        params?: { _meta?: Record<string, unknown> }
      }
      methods.push(message.method)
      if (message.method === "notifications/initialized") return new Response(null, { status: 202 })
      if (message.method === "server/discover") {
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            resultType: "complete",
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
          },
        })
      }
      if (message.params?._meta) {
        return Response.json(
          {
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2025-03-26"] } },
          },
          { status: 400 },
        )
      }
      const result =
        message.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "legacy", version: "1" } }
          : { tools: [] }
      return Response.json({ jsonrpc: "2.0", id: message.id, result })
    },
  })
  const manager = new SkillMcpManager()
  try {
    expect(
      await manager.listTools(
        { serverName: "fallback", skillName: "test", sessionID: "http" },
        { skillName: "test", config: { url: server.url.href } },
      ),
    ).toEqual([])
    expect(methods).toEqual(["server/discover", "tools/list", "initialize", "notifications/initialized", "tools/list"])
  } finally {
    await manager.disconnectAll()
    await server.stop(true)
  }
})

// omo#11406: a body this layer cannot parse stays the server's HTTP answer instead of a thrown parse error.
test("unparseable request and error bodies pass through as the server's answer", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: () => new Response("{not json", { status: 400, headers: { "Content-Type": "application/json" } }),
  })
  const modern = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/list",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
  })
  try {
    for (const body of ["not json", "null", modern]) {
      const response = await createProtocolHttpFetch(new ModernParameterHeaders())(server.url, { method: "POST", body })
      expect(response.status).toBe(400)
      expect(await response.text()).toBe("{not json")
    }
  } finally {
    await server.stop(true)
  }
})

function modernToolServer(
  listTools: () => unknown[],
  answerCall: (headers: Headers, id: number | string) => Response | undefined,
) {
  const log: { method: string; headers: Headers }[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 })
      const message = (await request.json()) as { id: number | string; method: string }
      log.push({ method: message.method, headers: request.headers })
      if (message.method === "tools/call") {
        const rejection = answerCall(request.headers, message.id)
        if (rejection) return rejection
      }
      const result =
        message.method === "server/discover"
          ? { resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} } }
          : message.method === "tools/list"
            ? { resultType: "complete", tools: listTools() }
            : { resultType: "complete", content: [] }
      return Response.json({ jsonrpc: "2.0", id: message.id, result })
    },
  })
  return { server, log }
}

const regionTool = {
  name: "regional",
  inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } },
}

test("modern tools/call mirrors x-mcp-header arguments and drops tools with invalid annotations", async () => {
  const duplicate = {
    name: "duplicate",
    inputSchema: {
      type: "object",
      properties: { a: { type: "string", "x-mcp-header": "A" }, b: { type: "string", "x-mcp-header": "a" } },
    },
  }
  const { server, log } = modernToolServer(
    () => [regionTool, duplicate],
    () => undefined,
  )
  const manager = new SkillMcpManager()
  const info = { serverName: "headers", skillName: "test", sessionID: "http" }
  const context = { skillName: "test", config: { url: server.url.href } }
  try {
    expect((await manager.listTools(info, context)).map((tool) => tool.name)).toEqual(["regional"])
    for (const region of ["eu", null, "z\u00fcrich"]) await manager.callTool(info, context, "regional", { region })
    const calls = log.filter((entry) => entry.method === "tools/call").map((entry) => entry.headers)
    expect(calls[0]?.get("Mcp-Param-Region")).toBe("eu")
    expect(calls[1]?.has("Mcp-Param-Region")).toBe(false)
    expect(calls[2]?.get("Mcp-Param-Region")).toBe(`=?base64?${Buffer.from("z\u00fcrich").toString("base64")}?=`)
    await expect(manager.callTool(info, context, "regional", { region: 5 })).rejects.toBeInstanceOf(
      ParameterHeaderValidationError,
    )
    expect(log.filter((entry) => entry.method === "tools/call")).toHaveLength(3)
  } finally {
    await manager.disconnectAll()
    await server.stop(true)
  }
})

test("a HeaderMismatch answer re-lists the tools once and resends the call with the new header", async () => {
  let lists = 0
  const { server, log } = modernToolServer(
    () => (lists++ === 0 ? [{ name: "regional", inputSchema: { type: "object" } }] : [regionTool]),
    (headers, id) =>
      headers.get("Mcp-Param-Region") === "eu"
        ? undefined
        : Response.json({ jsonrpc: "2.0", id, error: { code: -32020, message: "Header mismatch" } }, { status: 400 }),
  )
  const manager = new SkillMcpManager()
  const info = { serverName: "mismatch", skillName: "test", sessionID: "http" }
  const context = { skillName: "test", config: { url: server.url.href } }
  try {
    await manager.listTools(info, context)
    const result = await manager.callTool(info, context, "regional", { region: "eu" })
    expect(result.content).toEqual([])
    expect(log.map((entry) => entry.method)).toEqual([
      "server/discover",
      "tools/list",
      "tools/call",
      "tools/list",
      "tools/call",
    ])
  } finally {
    await manager.disconnectAll()
    await server.stop(true)
  }
})
