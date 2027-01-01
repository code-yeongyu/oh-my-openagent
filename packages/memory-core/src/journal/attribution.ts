import type { TranscriptOrigin, TranscriptSender } from "./entries"

function isSender(value: unknown): value is TranscriptSender {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "id" in value &&
    typeof value.id === "string" &&
    value.id.trim().length > 0 &&
    (!("label" in value) || typeof value.label === "string")
  )
}

export function hasAgentMarker(text: string): boolean {
  const start = text.trimStart()
  return start.startsWith("<hc from=") || start.startsWith("<hc>") || start.startsWith("[Scheduled prompt ")
}

export function transcriptAttribution(
  origin: unknown,
  sender: unknown,
  text: string,
  otherText?: string,
): { readonly origin: TranscriptOrigin; readonly sender?: TranscriptSender } {
  const agent = origin === "agent" || hasAgentMarker(text) || (otherText !== undefined && hasAgentMarker(otherText))
  if (
    (origin !== undefined && origin !== "person" && origin !== "agent" && origin !== "unknown") ||
    (sender !== undefined && !isSender(sender))
  )
    return { origin: agent ? "agent" : "unknown" }

  return {
    origin: agent ? "agent" : (origin ?? "unknown"),
    ...(sender === undefined ? {} : { sender }),
  }
}
