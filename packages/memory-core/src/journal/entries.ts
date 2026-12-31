import { transcriptAttribution } from "./attribution"

export const TOOL_ARGS_TRUNCATE_LIMIT = 300
/**
 * Tool results are the dominant term in transcript growth: a single `read` of a large file used
 * to enter the journal verbatim and then replay in every reflection payload. Capture keeps a
 * head+tail window so both the invocation shape and the outcome survive.
 */
export const TOOL_RESULT_TRUNCATE_LIMIT = 4096
export const REDACTED_REASONING_TEXT = "[REDACTED REASONING]"

export type TranscriptOrigin = "person" | "agent" | "unknown"

export interface TranscriptSender {
  readonly id: string
  readonly label?: string
}

type UserInput = {
  readonly kind: "user"
  readonly origin?: TranscriptOrigin
  readonly sender?: TranscriptSender
  readonly sent_at?: string
  readonly previous_message_id?: string
}

export type TextTranscriptEntry = (UserInput | { readonly kind: "assistant" | "reasoning" | "error" }) & {
  readonly text: string
  readonly captured_at: string
  readonly source_line_id: string
  readonly source_message_id: string
}

export type ToolCallTranscriptEntry = {
  readonly kind: "tool_call"
  readonly name?: string
  readonly argsText?: string
  readonly resultText?: string
  readonly resultOk?: boolean
  readonly captured_at: string
  readonly source_line_id: string
  readonly source_message_id: string
}

export type TranscriptEntry = TextTranscriptEntry | ToolCallTranscriptEntry

// Legacy journal and queue rows keep their expanded text, with unknown origin and no proof of consent.
export function transcriptOriginOf(entry: TranscriptEntry): TranscriptOrigin {
  return entry.kind === "user" ? transcriptAttribution(entry.origin, entry.sender, entry.text).origin : "unknown"
}

const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

export function isTranscriptTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_TIMESTAMP.test(value) || !Number.isFinite(Date.parse(value))) return false
  // Check the calendar day before applying the zone. Date accepts February 30 by rolling into March.
  return new Date(value.slice(0, 10)).getUTCDate() === Number(value.slice(8, 10))
}

type TranscriptBody =
  Omit<TextTranscriptEntry, "origin" | "sender" | "sent_at" | "previous_message_id"> | ToolCallTranscriptEntry

function hasTranscriptBody(row: Record<string, unknown>): row is TranscriptBody & Record<string, unknown> {
  if (
    typeof row.captured_at !== "string" ||
    typeof row.source_line_id !== "string" ||
    typeof row.source_message_id !== "string"
  )
    return false
  if (row.kind === "tool_call") return true
  return (
    (row.kind === "user" || row.kind === "assistant" || row.kind === "reasoning" || row.kind === "error") &&
    typeof row.text === "string"
  )
}

export function parseTranscriptEntry(value: unknown): TranscriptEntry | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  if (!hasTranscriptBody(row)) return undefined
  return normalizeTranscriptEntry(row)
}

export function normalizeTranscriptEntry(row: TranscriptBody & Record<string, unknown>): TranscriptEntry {
  const { origin, sender, sent_at, previous_message_id } = row
  if (row.kind !== "user") {
    if (origin === undefined && sender === undefined && sent_at === undefined && previous_message_id === undefined)
      return row
    const { origin: _origin, sender: _sender, sent_at: _time, previous_message_id: _previous, ...body } = row
    return body
  }

  if (previous_message_id !== undefined && (typeof previous_message_id !== "string" || !previous_message_id)) {
    const { previous_message_id: _invalid, ...rest } = row
    row = rest
  }
  const attribution = transcriptAttribution(origin, sender, row.text)
  const unchanged = attribution.origin === (origin === undefined ? "unknown" : origin) && attribution.sender === sender
  if (unchanged) {
    if (sent_at === undefined || isTranscriptTimestamp(sent_at)) return row
    const { sent_at: _invalidTime, ...rest } = row
    return rest
  }

  const { origin: _origin, sender: _sender, sent_at: _time, ...body } = row
  return {
    ...body,
    kind: "user",
    ...attribution,
    ...(isTranscriptTimestamp(sent_at) ? { sent_at } : {}),
  }
}

export type ProjectedToolCall = {
  readonly callId: string
  readonly name?: string
  readonly argsText?: string
  readonly resultText?: string
  readonly resultOk?: boolean
}

export type ProjectedReasoning = string | { readonly redacted: true }

export type TranscriptProjection =
  | (UserInput & { readonly messageId: string; readonly text: string })
  | { readonly kind: "error"; readonly messageId: string; readonly text: string }
  | {
      readonly kind: "assistant"
      readonly messageId: string
      readonly textBlocks?: readonly string[]
      readonly reasoningBlocks?: readonly ProjectedReasoning[]
      readonly toolCalls?: readonly ProjectedToolCall[]
    }

function textRow(
  kind: TextTranscriptEntry["kind"],
  text: string,
  capturedAt: string,
  sourceLineId: string,
  sourceMessageId: string,
): TextTranscriptEntry {
  return {
    kind,
    text,
    captured_at: capturedAt,
    source_line_id: sourceLineId,
    source_message_id: sourceMessageId,
  }
}

export function truncateToolResult(text: string, limit = TOOL_RESULT_TRUNCATE_LIMIT): string {
  if (text.length <= limit) return text
  const headLength = Math.ceil((limit * 3) / 4)
  const tailLength = limit - headLength
  const dropped = text.length - limit
  const tail = tailLength > 0 ? text.slice(text.length - tailLength) : ""
  return `${text.slice(0, headLength)}\n…[truncated ${dropped} chars]…\n${tail}`
}

export function projectTranscriptEntries(message: TranscriptProjection, capturedAt: string): TranscriptEntry[] {
  if (message.kind === "user" || message.kind === "error") {
    // An image-only user message is still a user turn: it is kept as an empty, non-canonical row so consent binding
    // (#10488) sees that it broke the adjacency between a proposal and the next reply. An empty error is dropped.
    if (message.kind === "error" && message.text.trim().length === 0) return []
    const { kind, text, messageId } = message
    const row = textRow(kind, text, capturedAt, `${messageId}:${kind}`, messageId)
    if (message.kind === "error") return [row]
    return [
      {
        ...row,
        kind: "user",
        ...transcriptAttribution(message.origin, message.sender, text),
        ...(message.previous_message_id ? { previous_message_id: message.previous_message_id } : {}),
        ...(isTranscriptTimestamp(message.sent_at) ? { sent_at: message.sent_at } : {}),
      },
    ]
  }

  const entries: TranscriptEntry[] = []
  const assistantText = (message.textBlocks ?? []).filter((text) => text.trim().length > 0).join("\n")
  if (assistantText.length > 0) {
    entries.push(textRow("assistant", assistantText, capturedAt, `${message.messageId}:assistant`, message.messageId))
  }

  for (const [index, reasoning] of (message.reasoningBlocks ?? []).entries()) {
    const text = typeof reasoning === "string" ? reasoning : REDACTED_REASONING_TEXT
    if (text.trim().length === 0) continue
    entries.push(textRow("reasoning", text, capturedAt, `${message.messageId}:reasoning:${index}`, message.messageId))
  }

  for (const toolCall of message.toolCalls ?? []) {
    entries.push({
      kind: "tool_call",
      name: toolCall.name,
      argsText: toolCall.argsText?.slice(0, TOOL_ARGS_TRUNCATE_LIMIT),
      resultText: toolCall.resultText === undefined ? undefined : truncateToolResult(toolCall.resultText),
      resultOk: toolCall.resultOk,
      captured_at: capturedAt,
      source_line_id: `${message.messageId}:tool:${toolCall.callId}`,
      source_message_id: message.messageId,
    })
  }
  return entries
}
