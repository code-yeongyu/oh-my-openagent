// given / when / then
import { describe, expect, test } from "bun:test"
import {
  DORITERM_MCP_OPS,
  DORITERM_MCP_SCOPES,
  resolveDoritermMcpCommand,
  type TermGatewayPort,
} from "../src/features/term-gateway.ts"
import { createDoritermMcpServer } from "../src/mcp/doriterm-server.ts"

function makeFakePort() {
  const calls: string[] = []
  const port: TermGatewayPort = {
    resolveBinary: () => "/fake/bin/hc",
    probe: () => ({ present: true, binary: "/fake/bin/hc" }),
    list: async () => {
      calls.push("list")
      return { ok: true, terminals: [{ id: "t-1", status: "running" }], count: 1 }
    },
    run: async () => {
      calls.push("run")
      return { ok: true, id: "t-9" }
    },
    read: async () => {
      calls.push("read")
      return { ok: true, id: "t-1", text: "hello" }
    },
    send: async () => {
      calls.push("send")
      return { ok: true, id: "t-1" }
    },
    wait: async () => {
      calls.push("wait")
      return { ok: true, id: "t-1", output: "finished" }
    },
    listOpenedTerminals: () => [],
    hasOpenedTerminal: () => false,
    recordOpenedTerminal: () => undefined,
  }
  return { calls, port }
}

function rpcLine(id: unknown, method: string, params?: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })
}

function parseResponse(line: string | undefined): Record<string, unknown> {
  expect(line).toBeDefined()
  const parsed = JSON.parse(line ?? "null") as unknown
  expect(parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)).toBe(true)
  return parsed as Record<string, unknown>
}

function resultOf(response: Record<string, unknown>): Record<string, unknown> {
  const result = response["result"]
  expect(result !== null && typeof result === "object" && !Array.isArray(result)).toBe(true)
  return result as Record<string, unknown>
}

function errorOf(response: Record<string, unknown>): Record<string, unknown> {
  const error = response["error"]
  expect(error !== null && typeof error === "object" && !Array.isArray(error)).toBe(true)
  return error as Record<string, unknown>
}

describe("doriterm MCP stdio server handleLine", () => {
  test("#given an initialize request offering a protocol version #when handled #then the offered version is echoed with tools capability and doriterm serverInfo", async () => {
    const { port } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    const response = parseResponse(
      await server.handleLine(
        rpcLine(1, "initialize", {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test-client", version: "0.0.1" },
        }),
      ),
    )
    expect(response["jsonrpc"]).toBe("2.0")
    expect(response["id"]).toBe(1)
    const result = resultOf(response)
    expect(result["protocolVersion"]).toBe("2025-03-26")
    expect(result["capabilities"]).toEqual({ tools: {} })
    expect(result["serverInfo"]).toEqual({ name: "doriterm", version: "0.1.0" })
  })

  test("#given an initialize request without a protocol version #when handled #then the default 2024-11-05 version is offered", async () => {
    const { port } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    const response = parseResponse(await server.handleLine(rpcLine("init-1", "initialize", {})))
    expect(response["id"]).toBe("init-1")
    expect(resultOf(response)["protocolVersion"]).toBe("2024-11-05")
  })

  test("#given a notifications/initialized line #when handled #then no response is produced", async () => {
    const { port } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    const line = JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
    expect(await server.handleLine(line)).toBeUndefined()
  })

  test("#given a ping request #when handled #then an empty result is returned", async () => {
    const { port } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    const response = parseResponse(await server.handleLine(rpcLine(7, "ping")))
    expect(response["id"]).toBe(7)
    expect(resultOf(response)).toEqual({})
  })

  test("#given tools/list #when handled #then exactly one doriterm_term tool is described with op and scope enums mirroring the registration args", async () => {
    const { port, calls } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    const response = parseResponse(await server.handleLine(rpcLine(2, "tools/list")))
    const result = resultOf(response)
    const tools = result["tools"] as Record<string, unknown>[]
    expect(tools).toHaveLength(1)
    expect(tools[0]?.["name"]).toBe("doriterm_term")
    const schema = tools[0]?.["inputSchema"] as Record<string, unknown>
    expect(schema["type"]).toBe("object")
    const properties = schema["properties"] as Record<string, Record<string, unknown>>
    expect(properties["op"]?.["enum"]).toEqual([...DORITERM_MCP_OPS])
    expect(properties["scope"]?.["enum"]).toEqual([...DORITERM_MCP_SCOPES])
    expect(properties["children"]?.["enum"]).toEqual(["any", "all"])
    expect(properties["command"]?.["type"]).toBe("string")
    expect(properties["argv"]?.["type"]).toBe("array")
    expect(properties["args"]?.["type"]).toBe("array")
    expect(properties["lines"]?.["type"]).toBe("number")
    expect(properties["bg"]?.["type"]).toBe("boolean")
    expect(schema["required"]).toEqual(["op", "scope"])
    expect(calls).toEqual([])
  })

  test("#given a read-scope list tools/call #when handled #then the fake port answers and the content text carries the ok result with isError false", async () => {
    const { port, calls } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    const response = parseResponse(
      await server.handleLine(
        rpcLine(3, "tools/call", { name: "doriterm_term", arguments: { op: "list", scope: "read" } }),
      ),
    )
    const result = resultOf(response)
    expect(result["isError"]).toBe(false)
    const content = result["content"] as Record<string, unknown>[]
    expect(content).toHaveLength(1)
    expect(content[0]?.["type"]).toBe("text")
    const text = JSON.parse(String(content[0]?.["text"])) as Record<string, unknown>
    expect(text["ok"]).toBe(true)
    expect(text["terminals"]).toEqual([{ id: "t-1", status: "running" }])
    expect(text["count"]).toBe(1)
    expect(calls).toEqual(["list"])
  })

  test("#given an act op with read scope #when handled #then an isError content refusal returns and the port is never called", async () => {
    const { port, calls } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    const response = parseResponse(
      await server.handleLine(
        rpcLine(4, "tools/call", {
          name: "doriterm_term",
          arguments: { op: "run", scope: "read", command: "make" },
        }),
      ),
    )
    const result = resultOf(response)
    expect(result["isError"]).toBe(true)
    const content = result["content"] as Record<string, unknown>[]
    const text = JSON.parse(String(content[0]?.["text"])) as Record<string, unknown>
    expect(text["ok"]).toBe(false)
    expect(String(text["error"])).toContain('requires scope "act"')
    expect(text["requiredScope"]).toBe("act")
    expect(calls).toEqual([])
  })

  test("#given an act-scope run tools/call #when handled #then the port run answers with isError false", async () => {
    const { port, calls } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    const response = parseResponse(
      await server.handleLine(
        rpcLine(5, "tools/call", {
          name: "doriterm_term",
          arguments: { op: "run", scope: "act", command: "make" },
        }),
      ),
    )
    const result = resultOf(response)
    expect(result["isError"]).toBe(false)
    const content = result["content"] as Record<string, unknown>[]
    const text = JSON.parse(String(content[0]?.["text"])) as Record<string, unknown>
    expect(text["ok"]).toBe(true)
    expect(text["id"]).toBe("t-9")
    expect(calls).toEqual(["run"])
  })

  test("#given an unknown tool name #when tools/call is handled #then a -32602 error returns and the port is never called", async () => {
    const { port, calls } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    const response = parseResponse(
      await server.handleLine(rpcLine(6, "tools/call", { name: "nope", arguments: { op: "list", scope: "read" } })),
    )
    expect(response["id"]).toBe(6)
    const error = errorOf(response)
    expect(error["code"]).toBe(-32602)
    expect(String(error["message"])).toContain("nope")
    expect(calls).toEqual([])
  })

  test("#given tools/call without an arguments object #when handled #then a -32602 error returns and the port is never called", async () => {
    const { port, calls } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    const response = parseResponse(
      await server.handleLine(rpcLine(8, "tools/call", { name: "doriterm_term" })),
    )
    expect(errorOf(response)["code"]).toBe(-32602)
    expect(calls).toEqual([])
  })

  test("#given an unknown method #when handled #then a -32601 error preserves the request id", async () => {
    const { port } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    const response = parseResponse(await server.handleLine(rpcLine(9, "resources/list")))
    expect(response["id"]).toBe(9)
    const error = errorOf(response)
    expect(error["code"]).toBe(-32601)
    expect(String(error["message"])).toContain("resources/list")
  })

  test("#given a malformed JSON line #when handled #then a parse error response returns without throwing", async () => {
    const { port } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    const response = parseResponse(await server.handleLine("{not json"))
    expect(response["id"]).toBeNull()
    expect(errorOf(response)["code"]).toBe(-32700)
  })

  test("#given a blank line #when handled #then no response is produced", async () => {
    const { port } = makeFakePort()
    const server = createDoritermMcpServer({ port })
    expect(await server.handleLine("   ")).toBeUndefined()
  })
})

describe("doriterm MCP stdio server start wiring", () => {
  test("#given in-memory input and output streams #when start drains input #then newline responses are written and notifications produce none", async () => {
    const { port, calls } = makeFakePort()
    async function* input(): AsyncGenerator<string> {
      yield `${rpcLine(1, "initialize", { protocolVersion: "2024-11-05" })}\n`
      yield `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`
      yield `${rpcLine(2, "tools/call", { name: "doriterm_term", arguments: { op: "list", scope: "read" } })}\n`
    }
    const written: string[] = []
    const server = createDoritermMcpServer({
      port,
      input: input(),
      output: {
        write: (chunk: string) => {
          written.push(chunk)
          return true
        },
      },
    })
    await server.start()
    const lines = written.join("").split("\n").filter((line) => line !== "")
    expect(lines).toHaveLength(2)
    expect(parseResponse(lines[0])["id"]).toBe(1)
    const second = parseResponse(lines[1])
    expect(second["id"]).toBe(2)
    expect(resultOf(second)["isError"]).toBe(false)
    expect(calls).toEqual(["list"])
  })
})

describe("resolveDoritermMcpCommand", () => {
  test("#given a dist layout where the sibling doriterm-server.js exists #when resolved #then bun run targets the dist sibling", () => {
    const command = resolveDoritermMcpCommand("file:///pkg/dist/index.js", (path) => path === "/pkg/dist/doriterm-server.js")
    expect(command).toEqual(["bun", "run", "/pkg/dist/doriterm-server.js"])
  })

  test("#given a src layout where the src entrypoint exists #when resolved #then bun run targets the src entrypoint", () => {
    const command = resolveDoritermMcpCommand(
      "file:///pkg/src/features/term-gateway.ts",
      (path) => path === "/pkg/src/mcp/doriterm-server.ts",
    )
    expect(command).toEqual(["bun", "run", "/pkg/src/mcp/doriterm-server.ts"])
  })

  test("#given neither candidate exists #when resolved #then the documented src path fallback is returned", () => {
    const command = resolveDoritermMcpCommand("file:///pkg/src/features/term-gateway.ts", () => false)
    expect(command).toEqual(["bun", "run", "/pkg/src/mcp/doriterm-server.ts"])
  })

  test("#given a throwing exists probe #when resolved #then resolution still falls back to the src path without throwing", () => {
    const command = resolveDoritermMcpCommand("file:///pkg/src/features/term-gateway.ts", () => {
      throw new Error("probe boom")
    })
    expect(command).toEqual(["bun", "run", "/pkg/src/mcp/doriterm-server.ts"])
  })
})
