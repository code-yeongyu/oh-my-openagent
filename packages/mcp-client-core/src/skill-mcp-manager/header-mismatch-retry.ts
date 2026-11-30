import type {
  JSONRPCError,
  JSONRPCMessage,
  JSONRPCRequest,
  JSONRPCResultResponse,
} from "@modelcontextprotocol/sdk/types.js"
import { log } from "../logger"
import type { ModernParameterHeaders } from "./parameter-headers"

export const HEADER_MISMATCH = -32020

type Answer = JSONRPCResultResponse | JSONRPCError

/**
 * A server that answers HeaderMismatch has a newer tool catalog than this
 * connection: list the tools once, rebuild the header annotations, and resend
 * the call once under a new id. The SDK only ever sees the original id.
 */
export class HeaderMismatchRetry {
  #sequence = 0
  readonly #internal = new Map<string, (answer: Answer) => void>()

  constructor(
    private readonly headers: ModernParameterHeaders,
    private readonly send: (request: JSONRPCRequest) => Promise<void>,
  ) {}

  filterListedTools(answer: JSONRPCResultResponse, firstPage: boolean): void {
    if (Array.isArray(answer.result.tools)) {
      answer.result.tools = this.headers.filterTools(answer.result.tools, firstPage, (message) =>
        log("[skill-mcp] rejected tool with invalid x-mcp-header annotation", { message }),
      )
    }
  }

  /** Answers to this class's own requests; they are never forwarded to the SDK. */
  consume(message: JSONRPCMessage): boolean {
    if (!("id" in message) || "method" in message) return false
    const resolve = this.#internal.get(String(message.id))
    if (!resolve) return false
    this.#internal.delete(String(message.id))
    resolve(message as Answer)
    return true
  }

  async retry(call: JSONRPCRequest, mismatch: JSONRPCError, deliver: (answer: Answer) => void): Promise<void> {
    try {
      let cursor: string | undefined
      let firstPage = true
      do {
        const page = await this.#request({
          jsonrpc: "2.0",
          id: `skill-mcp-relist-${this.#sequence++}`,
          method: "tools/list",
          params: cursor === undefined ? {} : { cursor },
        })
        if ("error" in page) throw new Error(page.error.message)
        this.filterListedTools(page, firstPage)
        firstPage = false
        cursor = typeof page.result.nextCursor === "string" ? page.result.nextCursor : undefined
      } while (cursor !== undefined)
    } catch {
      deliver(mismatch)
      return
    }
    if (!this.headers.has(call.params?.name)) {
      deliver({
        jsonrpc: "2.0",
        id: call.id,
        error: {
          code: mismatch.error.code,
          message: `MCP tool ${JSON.stringify(call.params?.name)} is no longer available`,
        },
      })
      return
    }
    try {
      const answer = await this.#request({ ...call, id: `skill-mcp-retry-${this.#sequence++}` })
      deliver({ ...answer, id: call.id })
    } catch {
      deliver(mismatch)
    }
  }

  #request(request: JSONRPCRequest): Promise<Answer> {
    const answered = Promise.withResolvers<Answer>()
    this.#internal.set(String(request.id), answered.resolve)
    this.send(request).catch((error: unknown) => {
      this.#internal.delete(String(request.id))
      answered.reject(error)
    })
    return answered.promise
  }
}
