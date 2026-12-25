import { isRecord, projectSeedTool, type SeedTool } from "./mcp-seed-catalog.ts"

export type LiveFetchResult =
  | {
      readonly kind: "ok"
      readonly httpStatus: number
      readonly serverVersion: string
      readonly tools: readonly SeedTool[]
    }
  | {
      readonly kind: "warning"
      readonly httpStatus: number | null
      readonly reason: string
    }

const DEFAULT_MAX_TOOL_LIST_PAGES = 100

export interface LiveFetchOptions {
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
  readonly maxPages?: number
}

function describeStatusFailure(status: number, phase: string): string {
  if (status === 429) return `${phase}: rate limited (HTTP 429)`
  if (status >= 500) return `${phase}: server error (HTTP ${status})`
  return `${phase}: unexpected HTTP ${status}`
}

async function readJsonRpcMessage(
  response: Response,
  expectedId: number,
): Promise<Record<string, unknown> | undefined> {
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase()
  const body = await response.text()
  const candidates: unknown[] = []
  if (contentType.includes("text/event-stream")) {
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n")
      if (data.length === 0) continue
      try {
        candidates.push(JSON.parse(data))
      } catch (error) {
        if (error instanceof SyntaxError) continue
        throw error
      }
    }
  } else {
    try {
      candidates.push(JSON.parse(body))
    } catch (error) {
      if (error instanceof SyntaxError) return undefined
      throw error
    }
  }
  const messages = candidates.filter(isRecord)
  return messages.find((message) => message.id === expectedId) ?? messages.at(-1)
}

// One MCP round without credentials; the single abort timer bounds initialize and every tools/list page.
export async function fetchLiveToolList(url: string, options: LiveFetchOptions = {}): Promise<LiveFetchResult> {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 15_000
  const maxPages = options.maxPages ?? DEFAULT_MAX_TOOL_LIST_PAGES
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const post = (body: unknown, extraHeaders: Record<string, string> = {}): Promise<Response> =>
      fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...extraHeaders },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    const initializeResponse = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "omo-mcp-seed-check", version: "0.0.0" },
      },
    })
    if (initializeResponse.status !== 200) {
      const reason = describeStatusFailure(initializeResponse.status, "initialize")
      await initializeResponse.text()
      return { kind: "warning", httpStatus: initializeResponse.status, reason }
    }
    const initializeMessage = await readJsonRpcMessage(initializeResponse, 1)
    const initializeResult = initializeMessage?.result
    if (initializeMessage?.error !== undefined || !isRecord(initializeResult)) {
      return { kind: "warning", httpStatus: 200, reason: "HTTP 200 initialize response carried no JSON-RPC result" }
    }
    const sessionId = initializeResponse.headers.get("mcp-session-id")
    const protocolVersion =
      typeof initializeResult.protocolVersion === "string" ? initializeResult.protocolVersion : "2025-11-25"
    const sessionHeaders: Record<string, string> = {
      "mcp-protocol-version": protocolVersion,
      ...(sessionId === null ? {} : { "mcp-session-id": sessionId }),
    }
    const notificationResponse = await post({ jsonrpc: "2.0", method: "notifications/initialized" }, sessionHeaders)
    await notificationResponse.text()
    const tools: SeedTool[] = []
    const seenToolNames = new Set<string>()
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    let pagesRead = 0
    let listComplete = false
    while (!listComplete) {
      pagesRead += 1
      const requestId = 1 + pagesRead
      const listResponse = await post(
        { jsonrpc: "2.0", id: requestId, method: "tools/list", params: cursor === undefined ? {} : { cursor } },
        sessionHeaders,
      )
      if (listResponse.status !== 200) {
        const reason = describeStatusFailure(listResponse.status, "tools/list")
        await listResponse.text()
        return { kind: "warning", httpStatus: listResponse.status, reason }
      }
      const listMessage = await readJsonRpcMessage(listResponse, requestId)
      const listResult = listMessage?.result
      if (listMessage?.error !== undefined || !isRecord(listResult) || !Array.isArray(listResult.tools)) {
        const errorDetail =
          isRecord(listMessage?.error) && typeof listMessage.error.message === "string"
            ? `: ${listMessage.error.message}`
            : ""
        return {
          kind: "warning",
          httpStatus: 200,
          reason: `HTTP 200 tools/list response carried no tools array${errorDetail}`,
        }
      }
      try {
        for (const rawTool of listResult.tools) {
          const tool = projectSeedTool(rawTool)
          if (seenToolNames.has(tool.name)) {
            return {
              kind: "warning",
              httpStatus: 200,
              reason: `HTTP 200 tools/list returned duplicate tool name ${JSON.stringify(tool.name)}; the tool list is not confirmed`,
            }
          }
          seenToolNames.add(tool.name)
          tools.push(tool)
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        return { kind: "warning", httpStatus: 200, reason: `HTTP 200 tools/list response is unreadable: ${detail}` }
      }
      const nextCursor = listResult.nextCursor
      if (nextCursor === undefined || nextCursor === null) {
        listComplete = true
        continue
      }
      if (typeof nextCursor !== "string") {
        return {
          kind: "warning",
          httpStatus: 200,
          reason: "HTTP 200 tools/list returned a non-string nextCursor; the tool list is not confirmed",
        }
      }
      if (seenCursors.has(nextCursor)) {
        return {
          kind: "warning",
          httpStatus: 200,
          reason: `tools/list returned a repeated nextCursor ${JSON.stringify(nextCursor)}; the tool list is not confirmed`,
        }
      }
      if (pagesRead >= maxPages) {
        return {
          kind: "warning",
          httpStatus: 200,
          reason: `tools/list did not finish within ${maxPages} pages; the tool list is not confirmed`,
        }
      }
      seenCursors.add(nextCursor)
      cursor = nextCursor
    }
    if (tools.length === 0) {
      return {
        kind: "warning",
        httpStatus: 200,
        reason: "HTTP 200 tools/list returned an empty tool list; the tool list is not confirmed",
      }
    }
    const serverInfo = isRecord(initializeResult.serverInfo) ? initializeResult.serverInfo : {}
    const serverVersion = typeof serverInfo.version === "string" ? serverInfo.version : ""
    return { kind: "ok", httpStatus: 200, serverVersion, tools }
  } catch (error) {
    const errorName =
      typeof error === "object" && error !== null && "name" in error ? String(Reflect.get(error, "name")) : ""
    if (errorName === "AbortError" || errorName === "TimeoutError") {
      return { kind: "warning", httpStatus: null, reason: `timed out after ${timeoutMs}ms` }
    }
    const detail = error instanceof Error ? error.message : String(error)
    return { kind: "warning", httpStatus: null, reason: `network error: ${detail}` }
  } finally {
    clearTimeout(timer)
  }
}
