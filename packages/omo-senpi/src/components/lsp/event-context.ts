import type { ToolResultLike } from "./post-edit-diagnostics.js"

export function isToolResultLike(value: unknown): value is ToolResultLike {
  if (!isRecord(value)) return false
  return (
    typeof value["toolCallId"] === "string" &&
    typeof value["toolName"] === "string" &&
    isRecord(value["input"]) &&
    Array.isArray(value["content"]) &&
    typeof value["isError"] === "boolean"
  )
}

export function sessionIdFromContext(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  const sessionManager = value["sessionManager"]
  if (!isRecord(sessionManager)) return undefined
  const getSessionId = sessionManager["getSessionId"]
  if (typeof getSessionId !== "function") return undefined
  const sessionId: unknown = Reflect.apply(getSessionId, sessionManager, [])
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
