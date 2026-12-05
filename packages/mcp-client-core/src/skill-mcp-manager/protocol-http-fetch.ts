import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js"
import { HEADER_MISMATCH } from "./header-mismatch-retry"
import type { ModernParameterHeaders } from "./parameter-headers"

type OutgoingMessage = {
  method?: string
  params?: { name?: string; uri?: string; arguments?: unknown; _meta?: Record<string, unknown> }
}

// A body this layer cannot read is not a modern request; the server answers it as it is (omo#11406).
function parseOutgoing(body: string): OutgoingMessage | undefined {
  try {
    const message: unknown = JSON.parse(body)
    return typeof message === "object" && message !== null ? (message as OutgoingMessage) : undefined
  } catch {
    return undefined
  }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.clone().json()
  } catch {
    return undefined
  }
}

// Errors the bridge answers itself (legacy fallback, header re-list) arrive as
// HTTP 400; the SDK only hands JSON-RPC errors to the bridge on a 2xx.
const BRIDGED_ERROR_CODES = new Set([-32022, HEADER_MISMATCH])

export function createProtocolHttpFetch(
  parameterHeaders: ModernParameterHeaders,
  inner: FetchLike = (input, init) => fetch(input, init),
): FetchLike {
  return async (input, init) => {
    if (typeof init?.body !== "string") return inner(input, init)
    const message = parseOutgoing(init.body)
    if (!message?.params?._meta?.["io.modelcontextprotocol/protocolVersion"]) return inner(input, init)
    const headers = new Headers(init.headers)
    headers.set("Mcp-Method", String(message.method))
    const name =
      message.method === "resources/read"
        ? message.params.uri
        : message.method === "tools/call" || message.method === "prompts/get"
          ? message.params.name
          : undefined
    if (name !== undefined) {
      headers.set(
        "Mcp-Name",
        /^[\x21-\x7e]+$/.test(name) && !name.startsWith("=?base64?")
          ? name
          : `=?base64?${Buffer.from(name).toString("base64")}?=`,
      )
    }
    parameterHeaders.append(
      headers,
      message.method === "tools/call" ? message.params.name : undefined,
      message.params.arguments,
    )
    const response = await inner(input, { ...init, headers })
    if (response.status === 400 && response.headers.get("content-type")?.includes("application/json")) {
      // A malformed error body stays the server's HTTP error instead of becoming a parse exception.
      const body = await readJson(response)
      if (
        typeof body === "object" &&
        body !== null &&
        "error" in body &&
        typeof body.error === "object" &&
        body.error !== null &&
        "code" in body.error &&
        typeof body.error.code === "number" &&
        BRIDGED_ERROR_CODES.has(body.error.code)
      ) {
        return new Response(response.body, { status: 200, headers: response.headers })
      }
    }
    return response
  }
}
