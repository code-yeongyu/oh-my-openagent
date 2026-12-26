// Session readers for the kibitzer recall channel: the entry parsers, the planner's user-only
// window and the judge's dual-role transcript. Memory-owned hidden channels are excluded so a
// previous hint cannot re-enter the query. session-window.ts folds these into bounded facts.

import { MEMORY_NOTICE_CUSTOM_TYPE } from "./memory-notice-type"

export const RECALL_CUSTOM_TYPE = "omo-kibitzer:recall"

/** Newest conversation texts feeding the query planner; older turns are not what the user is on. */
export const RECALL_TEXT_WINDOW = 6

// Memory-owned hidden channels. Their content is derived FROM memory, so feeding them back into
// the query planner would make recall search for the hint it just injected.
export const EXCLUDED_CUSTOM_TYPES: ReadonlySet<string> = new Set([
  RECALL_CUSTOM_TYPE,
  "omo-memorian:recall",
  MEMORY_NOTICE_CUSTOM_TYPE,
])

/** One line of the judge's transcript window: both roles, oldest first. */
export interface RecallTranscriptTurn {
  readonly role: "user" | "assistant"
  readonly text: string
}

export function judgeTurn(entry: unknown): RecallTranscriptTurn | undefined {
  if (!isRecord(entry)) return undefined
  if (entry.type !== "message") return undefined
  const message = entry.message
  if (!isRecord(message)) return undefined
  if (message.role !== "user" && message.role !== "assistant") return undefined
  if (typeof message.customType === "string" && EXCLUDED_CUSTOM_TYPES.has(message.customType)) return undefined
  const text = textOf(message.content)
  if (text.trim().length === 0) return undefined
  return { role: message.role, text }
}

/** The session id of the live ctx; reads no branch. */
export function readSessionId(eventCtx: unknown): string | undefined {
  if (!isRecord(eventCtx)) return undefined
  const manager = eventCtx.sessionManager
  if (!isRecord(manager)) return undefined
  const getSessionId = manager.getSessionId
  if (typeof getSessionId !== "function") return undefined
  const id: unknown = Reflect.apply(getSessionId, manager, [])
  return typeof id === "string" && id.length > 0 ? id : undefined
}

/** The newest assistant text, trimmed; undefined when the entry is not an exposed assistant turn. */
export function assistantTurn(entry: unknown): string | undefined {
  if (!isRecord(entry) || entry.type !== "message") return undefined
  const message = entry.message
  if (!isRecord(message) || message.role !== "assistant") return undefined
  if (typeof message.customType === "string" && EXCLUDED_CUSTOM_TYPES.has(message.customType)) return undefined
  return textOf(message.content).trim()
}

export function userText(entry: unknown): string | undefined {
  const text = userTurnText(entry)
  return text === undefined || text.trim().length === 0 ? undefined : text
}

/** The text of a real user turn, possibly empty (an image-only message); undefined for anything that is not a user turn. */
export function userTurnText(entry: unknown): string | undefined {
  if (!isRecord(entry)) return undefined
  if (entry.type === "custom_message" || entry.type === "custom") return undefined
  if (entry.type !== "message") return undefined
  const message = entry.message
  if (!isRecord(message)) return undefined
  if (message.role !== "user") return undefined
  if (typeof message.customType === "string" && EXCLUDED_CUSTOM_TYPES.has(message.customType)) return undefined
  return textOf(message.content)
}

export function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== "text") continue
    if (typeof block.text === "string") parts.push(block.text)
  }
  return parts.join("\n")
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
