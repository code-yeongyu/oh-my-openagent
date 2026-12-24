import type { SenpiExtensionAPI } from "./types"

type ContextTextTransform = (text: string, segment?: Record<string, unknown>) => string

// Senpi deep-copies the whole transcript for every model request unless each context hook declares that it
// never writes to a message it is given. Register omo's context hooks here: they return new objects for what they change.
export function onSharedContext(pi: SenpiExtensionAPI, handler: Parameters<SenpiExtensionAPI["on"]>[1]): void {
  pi.on("context", handler, { mutatesMessages: false })
}

// Senpi skips incomplete blocks when rewriting replay headers, but leaves them
// for the image scan and provider. Filter only the provider view, not session history.
export function projectReplayContext(payload: unknown): { messages: unknown[] } | undefined {
  if (!isRecord(payload) || !Array.isArray(payload["messages"])) return
  const messages: unknown[] = payload["messages"]
  let projected: unknown[] | undefined
  for (const [index, message] of messages.entries()) {
    if (isRecord(message) && message["role"] === "assistant" && Array.isArray(message["content"])) {
      const blocks: unknown[] = message["content"]
      if (blocks.some(isIncompleteReplayBlock)) {
        projected ??= messages.slice(0, index)
        const content = blocks.filter((block) => !isIncompleteReplayBlock(block))
        if (content.length > 0) projected.push({ ...message, content })
        continue
      }
    }
    projected?.push(message)
  }
  return projected && { messages: projected }
}

function isIncompleteReplayBlock(block: unknown): boolean {
  return block == null || (isRecord(block) && block["type"] === "text" && typeof block["text"] !== "string")
}

// Keep producer-owned segment boundaries current when an earlier context hook changes text.
export function transformContextText(
  message: Record<string, unknown>,
  transform: ContextTextTransform,
): Record<string, unknown> {
  const content = message["content"]
  if (typeof content !== "string") return message
  const details = message["details"]
  const segments = Array.isArray(details)
    ? details
    : isRecord(details) && Array.isArray(details["items"])
      ? details["items"]
      : undefined
  if (message["customType"] !== "omo-senpi:wake" || !segments)
    return { ...message, content: transform(content, message) }
  let cursor = 0
  let selected = ""
  const updated = segments.map((detail: unknown) => {
    if (!isRecord(detail) || !Array.isArray(detail["contentRange"])) return detail
    const [start, end] = detail["contentRange"]
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < cursor || end < start || end > content.length)
      return detail
    selected += transform(content.slice(cursor, start))
    const selectedStart = selected.length
    selected += transform(content.slice(start, end), detail)
    cursor = end
    return { ...detail, contentRange: [selectedStart, selected.length] }
  })
  selected += transform(content.slice(cursor))
  return { ...message, content: selected, details: isRecord(details) ? { ...details, items: updated } : updated }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
