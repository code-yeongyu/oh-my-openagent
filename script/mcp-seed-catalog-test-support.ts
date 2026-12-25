import { createServer, type IncomingMessage, type ServerResponse } from "node:http"

export interface MockToolPage {
  readonly tools: unknown[]
  readonly nextCursor?: unknown
}

export interface MockMcpOptions {
  readonly status?: number
  readonly toolListStatus?: number
  readonly rawToolListBody?: string
  readonly tools?: unknown[]
  readonly toolListPages?: (cursor: unknown, pageIndex: number) => MockToolPage
  readonly serverVersion?: string
  readonly delayMs?: number
  readonly rawBody?: string
  readonly sse?: boolean
}

export interface MockMcpServer {
  readonly url: string
  readonly requests: () => number
  readonly methods: () => readonly string[]
  readonly cursors: () => readonly unknown[]
  readonly close: () => Promise<void>
}

interface MockRequestBody {
  readonly id?: number
  readonly method?: string
  readonly params?: unknown
}

function buildResponse(body: MockRequestBody, options: MockMcpOptions): unknown {
  if (body.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id: body.id,
      result: {
        protocolVersion: "2025-11-25",
        serverInfo: { name: "mock-mcp", version: options.serverVersion ?? "1.0.0" },
        capabilities: { tools: {} },
      },
    }
  }
  if (body.method === "notifications/initialized") return undefined
  if (body.method === "tools/list") {
    return { jsonrpc: "2.0", id: body.id, result: { tools: options.tools ?? [] } }
  }
  return { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "unknown method" } }
}

export async function startMockMcpServer(options: MockMcpOptions = {}): Promise<MockMcpServer> {
  const methods: string[] = []
  const cursors: unknown[] = []
  let requestCount = 0
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    requestCount += 1
    const chunks: Buffer[] = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const respond = (): void => {
        if (options.status !== undefined && options.status !== 200) {
          response.writeHead(options.status, { "content-type": "text/plain" })
          response.end("upstream failure")
          return
        }
        if (options.rawBody !== undefined) {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(options.rawBody)
          return
        }
        let body: MockRequestBody = {}
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as MockRequestBody
        } catch {
          body = {}
        }
        if (typeof body.method === "string") methods.push(body.method)
        const toolListCursor =
          typeof body.params === "object" && body.params !== null && "cursor" in body.params
            ? (body.params as { cursor?: unknown }).cursor
            : undefined
        if (body.method === "tools/list") cursors.push(toolListCursor)
        if (body.method === "tools/list" && options.rawToolListBody !== undefined) {
          response.writeHead(200, { "content-type": "application/json" })
          response.end(options.rawToolListBody)
          return
        }
        const toolListStatus =
          body.method === "tools/list" && options.toolListStatus !== undefined ? options.toolListStatus : 200
        if (toolListStatus !== 200) {
          response.writeHead(toolListStatus, { "content-type": "text/plain" })
          response.end("upstream failure")
          return
        }
        let payload: unknown
        if (body.method === "tools/list" && options.toolListPages !== undefined) {
          const page = options.toolListPages(toolListCursor, cursors.length - 1)
          payload = {
            jsonrpc: "2.0",
            id: body.id,
            result: { tools: page.tools, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) },
          }
        } else {
          payload = buildResponse(body, options)
        }
        if (payload === undefined) {
          response.writeHead(202)
          response.end()
          return
        }
        if (options.sse === true) {
          response.writeHead(200, { "content-type": "text/event-stream" })
          response.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
          return
        }
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify(payload))
      }
      if (options.delayMs !== undefined && options.delayMs > 0) setTimeout(respond, options.delayMs)
      else respond()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("mock MCP server has no port")
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    requests: () => requestCount,
    methods: () => methods,
    cursors: () => cursors,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}
