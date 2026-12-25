import {
  createTermGatewayPort,
  DORITERM_MCP_OPS,
  DORITERM_MCP_SCOPES,
  executeDoritermMcpOp,
  type TermGatewayPort,
} from "../features/term-gateway.ts"

// Residual lane: real stdio MCP entrypoint for the doriterm claim.
// Minimal newline-delimited JSON-RPC 2.0 subset with zero new
// dependencies, following the lsp-core framing precedent
// (packages/lsp-core/src/mcp.ts): notifications get no response,
// unknown methods are -32601, unknown tools are -32602.

export const DORITERM_MCP_SERVER_NAME = "doriterm"
export const DORITERM_MCP_SERVER_VERSION = "0.1.0"
export const DORITERM_MCP_DEFAULT_PROTOCOL_VERSION = "2024-11-05"
export const DORITERM_MCP_TOOL_NAME = "doriterm_term"

export interface DoritermMcpServerInfo {
  name: string
  version: string
}

export interface DoritermMcpWritable {
  write(chunk: string): unknown
}

export type DoritermMcpReadable = AsyncIterable<string | Uint8Array>

export interface DoritermMcpServerDeps {
  port?: TermGatewayPort
  input?: DoritermMcpReadable
  output?: DoritermMcpWritable
  serverInfo?: DoritermMcpServerInfo
}

export interface DoritermMcpServer {
  readonly serverInfo: DoritermMcpServerInfo
  handleLine(line: string): Promise<string | undefined>
  start(): Promise<void>
}

type JsonRpcId = string | number | null

const DEFAULT_SERVER_INFO: DoritermMcpServerInfo = {
  name: DORITERM_MCP_SERVER_NAME,
  version: DORITERM_MCP_SERVER_VERSION,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function jsonRpcId(value: unknown): JsonRpcId {
  return typeof value === "string" || typeof value === "number" || value === null ? value : null
}

function successResponse(id: JsonRpcId, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result })
}

function errorResponse(id: JsonRpcId, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })
}

function doritermTermTool(): Record<string, unknown> {
  return {
    name: DORITERM_MCP_TOOL_NAME,
    description:
      "Single doriterm MCP tool over hc terminals. Pass op (list, run, read, send, wait) plus that op arguments and a scope. Scope read allows only list and read; run, send and wait require scope act. The scope check runs before any hc spawn.",
    inputSchema: {
      type: "object",
      properties: {
        op: { type: "string", enum: [...DORITERM_MCP_OPS] },
        scope: { type: "string", enum: [...DORITERM_MCP_SCOPES] },
        name: { type: "string" },
        label: { type: "string" },
        status: { type: "string" },
        command: { type: "string" },
        argv: { type: "array", items: { type: "string" } },
        args: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
        bg: { type: "boolean" },
        id: { type: "string" },
        terminalId: { type: "string" },
        lines: { type: "number" },
        text: { type: "string" },
        wait: { type: "boolean" },
        force: { type: "boolean" },
        timeoutMs: { type: "number" },
        children: { type: "string", enum: ["any", "all"] },
        marker: { type: "string" },
        outputMarker: { type: "string" },
      },
      required: ["op", "scope"],
    },
  }
}

export function createDoritermMcpServer(deps: DoritermMcpServerDeps = {}): DoritermMcpServer {
  const port: TermGatewayPort = deps.port ?? createTermGatewayPort({})
  const serverInfo: DoritermMcpServerInfo = deps.serverInfo ?? { ...DEFAULT_SERVER_INFO }

  async function handleLine(line: string): Promise<string | undefined> {
    if (line.trim() === "") return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(line) as unknown
    } catch {
      return errorResponse(null, -32700, "Parse error")
    }
    if (!isRecord(parsed)) return errorResponse(null, -32600, "Invalid Request")
    const hasId = Object.prototype.hasOwnProperty.call(parsed, "id")
    const id = jsonRpcId(parsed["id"])
    const method = parsed["method"]
    if (typeof method !== "string") {
      return hasId ? errorResponse(id, -32600, "Invalid Request: method must be a string") : undefined
    }
    const params = isRecord(parsed["params"]) ? parsed["params"] : undefined

    if (method === "notifications/initialized") return undefined
    if (method === "initialize") {
      if (!hasId) return undefined
      const offered = params?.["protocolVersion"]
      const protocolVersion =
        typeof offered === "string" && offered !== "" ? offered : DORITERM_MCP_DEFAULT_PROTOCOL_VERSION
      return successResponse(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo,
      })
    }
    if (method === "ping") return hasId ? successResponse(id, {}) : undefined
    if (method === "tools/list") return hasId ? successResponse(id, { tools: [doritermTermTool()] }) : undefined
    if (method === "tools/call") {
      if (!hasId) return undefined
      const name = params?.["name"]
      if (name !== DORITERM_MCP_TOOL_NAME) {
        return errorResponse(id, -32602, `Unknown tool: ${String(name)}`)
      }
      const args = params?.["arguments"]
      if (!isRecord(args)) {
        return errorResponse(id, -32602, "tools/call requires params.arguments as an object")
      }
      try {
        const result = await executeDoritermMcpOp(port, args)
        return successResponse(id, {
          content: [{ type: "text", text: JSON.stringify(result) }],
          isError: result.ok === false,
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return successResponse(id, {
          content: [{ type: "text", text: JSON.stringify({ ok: false, error: message }) }],
          isError: true,
        })
      }
    }
    if (!hasId || method.startsWith("notifications/")) return undefined
    return errorResponse(id, -32601, `Method not found: ${method}`)
  }

  async function start(): Promise<void> {
    const input: DoritermMcpReadable = deps.input ?? process.stdin
    const output: DoritermMcpWritable = deps.output ?? process.stdout
    const decoder = new TextDecoder()
    let buffer = ""
    const emit = async (line: string): Promise<void> => {
      const response = await handleLine(line)
      if (response !== undefined) output.write(`${response}\n`)
    }
    for await (const chunk of input) {
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true })
      let newline = buffer.indexOf("\n")
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        await emit(line)
        newline = buffer.indexOf("\n")
      }
    }
    buffer += decoder.decode()
    if (buffer.trim() !== "") await emit(buffer)
  }

  return { serverInfo, handleLine, start }
}

if (import.meta.main) {
  const server = createDoritermMcpServer()
  void server.start().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err)
    process.stderr.write(`doriterm MCP server failed: ${message}\n`)
    process.exitCode = 1
  })
}
