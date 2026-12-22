import type { Limits, MethodName, MethodParams } from "./engine-schema.generated.ts"

export type RpcErrorCode = "request_too_large" | "malformed_reply"

/** A line that must not be sent, or one the engine must not have written. */
export class RpcError extends Error {
  readonly code: RpcErrorCode

  constructor(code: RpcErrorCode, message: string) {
    super(message)
    this.name = "RpcError"
    this.code = code
  }
}

/** One line from the engine, before the caller matches its id to a request. */
export type EngineLine =
  | { readonly kind: "result"; readonly id: number; readonly result: unknown }
  | { readonly kind: "refusal"; readonly id: number | null; readonly rpcCode: number; readonly data: EngineFields }
  | { readonly kind: "notification"; readonly method: string }

export type EngineFields = Readonly<Record<string, unknown>>

const encoder = new TextEncoder()

/** The request line for a typed call. The limit counts the UTF-8 bytes of the line without its newline. */
export function encodeRequest<M extends MethodName>(
  id: number,
  method: M,
  params: Readonly<MethodParams[M]>,
  limits: Pick<Limits, "maxRequestBytes">,
): string {
  const line = JSON.stringify({ jsonrpc: "2.0", id, method, params })
  const bytes = encoder.encode(line).byteLength
  if (bytes > limits.maxRequestBytes) {
    throw new RpcError(
      "request_too_large",
      `${method} needs ${bytes} bytes; the engine takes ${limits.maxRequestBytes}`,
    )
  }
  return `${line}\n`
}

/** `$/cancel` names the request it gives up on and, as a notification, gets no reply. */
export function encodeCancel(id: number): string {
  return `${JSON.stringify({ jsonrpc: "2.0", method: "$/cancel", params: { id } })}\n`
}

export function isFields(value: unknown): value is EngineFields {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function decodeLine(line: Uint8Array): EngineLine {
  const message = parse(line)
  if (!isFields(message) || message.jsonrpc !== "2.0") throw malformed("not a JSON-RPC message")
  const { id, method, error } = message
  if (id === undefined && typeof method === "string") return { kind: "notification", method }
  const hasResult = "result" in message
  if (hasResult === "error" in message) throw malformed("a reply carries either a result or an error")
  if (hasResult) {
    if (typeof id !== "number") throw malformed("a result names no request")
    return { kind: "result", id, result: message.result }
  }
  if ((typeof id !== "number" && id !== null) || !isFields(error) || typeof error.code !== "number") {
    throw malformed("an error reply is incomplete")
  }
  return { kind: "refusal", id, rpcCode: error.code, data: isFields(error.data) ? error.data : {} }
}

function parse(line: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(line))
  } catch (cause) {
    // Invalid UTF-8 raises TypeError and invalid JSON raises SyntaxError; both are the engine's fault.
    if (cause instanceof SyntaxError || cause instanceof TypeError) throw malformed("not UTF-8 JSON")
    throw cause
  }
}

function malformed(reason: string): RpcError {
  return new RpcError("malformed_reply", `The engine wrote a bad line: ${reason}`)
}
