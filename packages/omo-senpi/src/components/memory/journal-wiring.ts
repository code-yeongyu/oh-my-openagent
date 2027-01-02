// Senpi session events -> transcript journal wiring (plan todo 21).
// agent_settled is the authoritative branch-delta scan; session_start reconciles
// entries missed after crashes or downtime. message_end never writes; turn_end is
// unused. Row shapes and idempotency live in memory-core (projectTranscriptEntries,
// TranscriptJournal keyed by source_line_id); this module maps persisted senpi
// branch entries onto TranscriptProjection and joins tool results into their tool
// calls by toolCallId. Journals live at <identity runtime>/transcripts/<sessionId>/.

import { join } from "node:path"

import {
  isTranscriptTimestamp,
  JournalLockTimeoutError,
  transcriptAttribution,
  TranscriptJournal,
  type AppendResult,
  type MemoryIdentityPaths,
  type ProjectedReasoning,
  type ProjectedToolCall,
  type TranscriptProjection,
} from "@oh-my-opencode/memory-core"

import type { ComponentLogger, SenpiExtensionAPI } from "../../extension/types"
import { isMemoryOffEntry, isMemorySessionBinding, MEMORY_BINDING_CUSTOM_TYPE } from "./binding"
import { createJournalResidency } from "./journal-residency"
import { EXCLUDED_CUSTOM_TYPES } from "./recall-session-read"

export interface MemoryJournalWiringOptions {
  readonly identityPaths: MemoryIdentityPaths
  readonly createJournal?: (journalDir: string) => TranscriptJournal
  readonly now?: () => number
  readonly logger?: ComponentLogger
}

export interface MemoryJournalWiring {
  register(pi: SenpiExtensionAPI): void
  journalFor(sessionId: string): TranscriptJournal
  /** Drops the session's cached transcript once the session ends; its journal on disk is kept. */
  release(sessionId: string): void
  reconcileSession(eventCtx: unknown, signal?: AbortSignal): Promise<AppendResult>
}

const NOOP_APPEND: AppendResult = { appended: 0, skipped: 0 }

function isJournalLockFailure(error: unknown): boolean {
  if (error instanceof JournalLockTimeoutError) return true
  if (error instanceof Error && "code" in error && error.code === "EEXIST") return true
  return false
}

export function createMemoryJournalWiring(options: MemoryJournalWiringOptions): MemoryJournalWiring {
  const createJournal =
    options.createJournal ??
    ((journalDir: string) =>
      new TranscriptJournal({
        journalDir,
        warn: (message, fields) => options.logger?.warn(message, { ...fields }),
      }))
  const residency = createJournalResidency(
    (sessionId) => createJournal(join(options.identityPaths.transcripts, sessionId)),
    options.now ?? Date.now,
  )
  const journalFor = residency.journalFor

  async function reconcileSession(eventCtx: unknown, signal?: AbortSignal): Promise<AppendResult> {
    const surface = await readBranchSurface(eventCtx)
    if (surface === undefined) return NOOP_APPEND
    try {
      return await journalFor(surface.sessionId).reconcile(surface.projections, signal)
    } catch (error: unknown) {
      // A contended journal lock is best-effort bookkeeping: the next settle or session_start
      // reconcile is idempotent (keyed by source_line_id), so degrade instead of surfacing an
      // extension error. Covers both the typed timeout and a mixed-version raw EEXIST.
      if (isJournalLockFailure(error)) {
        options.logger?.warn("transcript journal reconcile skipped: lock contention", {
          sessionId: surface.sessionId,
          error: String(error),
        })
        return NOOP_APPEND
      }
      throw error
    }
  }

  return {
    journalFor,
    release: residency.release,
    reconcileSession,
    register(pi) {
      pi.on("session_start", (_payload, eventCtx) => reconcileSession(eventCtx))
      pi.on("agent_settled", (_payload, eventCtx) => reconcileSession(eventCtx))
    },
  }
}

interface BranchSurface {
  readonly sessionId: string
  readonly projections: readonly TranscriptProjection[]
}

export async function readBranchSurface(eventCtx: unknown): Promise<BranchSurface | undefined> {
  if (!isRecord(eventCtx)) return undefined
  const manager = eventCtx.sessionManager
  if (!isRecord(manager)) return undefined
  const getBranch = manager.getBranch
  const getSessionId = manager.getSessionId
  if (typeof getBranch !== "function" || typeof getSessionId !== "function") return undefined
  const sessionId: unknown = Reflect.apply(getSessionId, manager, [])
  const entries: unknown = await Reflect.apply(getBranch, manager, [undefined, { withoutImages: true }])
  if (!Array.isArray(entries) || typeof sessionId !== "string" || sessionId.length === 0) {
    return undefined
  }
  return { sessionId, projections: projectSessionEntries(entries, true) }
}

interface SessionMessage {
  readonly previous: string | undefined
  readonly id: string | undefined
  readonly role: string
  readonly body: Record<string, unknown>
  readonly entry: Record<string, unknown>
}

export function sessionUserInput(entry: Record<string, unknown>, content: unknown) {
  const body = typeof content === "string" ? content : textBlocksOf(content).join("\n")
  const { inputAttribution, inputText, inputSender } = entry
  let original: string | undefined
  if (inputAttribution === "user") {
    if (typeof inputText === "string" && !("inputUnchanged" in entry)) original = inputText
    if (entry.inputUnchanged === true && !("inputText" in entry))
      original = typeof content === "string" ? content : textBlocksOf(content, true).join("\n")
  }
  const source = inputAttribution === "agent" ? "agent" : original === undefined ? "unknown" : "person"
  const { origin, sender } = transcriptAttribution(source, inputSender, body, stringOf(inputText))
  return {
    text: original ?? body,
    origin,
    ...(sender === undefined
      ? {}
      : { sender: { id: sender.id, ...(sender.label === undefined ? {} : { label: sender.label }) } }),
  }
}

function sentAt(messageTime: unknown, entryTime: unknown): string | undefined {
  const timestamp = typeof messageTime === "number" ? new Date(messageTime).toJSON() : messageTime
  if (isTranscriptTimestamp(timestamp)) return timestamp
  return isTranscriptTimestamp(entryTime) ? entryTime : undefined
}

// Every delivered message occupies a turn, including image-only input, bash output and tool results.
export function sessionMessages(entries: readonly unknown[], journal = false): SessionMessage[] {
  const messages: SessionMessage[] = []
  let enabled: boolean | undefined
  let last: SessionMessage | undefined
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    if (journal && entry.type === "custom" && entry.customType === MEMORY_BINDING_CUSTOM_TYPE) {
      const on = isMemorySessionBinding(entry.data)
      if (!on && !isMemoryOffEntry(entry)) continue
      // Retain the recovery scan only if the branch has no record at all. An edit can precede its record.
      const edited = last?.id !== undefined && Reflect.get(Object(entry.data), "message") === last.id ? last : undefined
      if (enabled === undefined) messages.length = 0
      if (edited !== undefined) {
        if (messages.at(-1) === edited) messages.pop()
        if (on) messages.push(edited)
      }
      enabled = on
      continue
    }
    if (entry.type !== "message" && entry.type !== "custom_message") continue
    const body = entry.type === "custom_message" ? entry : isRecord(entry.message) ? entry.message : {}
    if (EXCLUDED_CUSTOM_TYPES.has(stringOf(body.customType) ?? "")) continue
    const role = entry.type === "custom_message" ? "custom" : (stringOf(body.role) ?? "unknown")
    last = { id: stringOf(entry.id), previous: last?.id, role, body, entry }
    if (enabled !== false) messages.push(last)
  }
  return messages
}

export function projectSessionEntries(entries: readonly unknown[], journal = false): TranscriptProjection[] {
  const toolResults = new Map<string, { readonly resultText: string; readonly resultOk: boolean }>()
  const messages = sessionMessages(entries, journal)
  for (const message of messages) {
    if (message.role !== "toolResult" || message.id === undefined) continue
    const toolCallId = stringOf(message.body.toolCallId)
    if (toolCallId === undefined) continue
    toolResults.set(toolCallId, {
      resultText: textBlocksOf(message.body.content).join("\n"),
      resultOk: message.body.isError !== true,
    })
  }

  const projections: TranscriptProjection[] = []
  for (const message of messages) {
    if (message.id === undefined) continue
    const previous = message.previous
    if (message.role === "user") {
      const timestamp = sentAt(message.body.timestamp, message.entry.timestamp)
      projections.push({
        kind: "user",
        messageId: message.id,
        ...(previous ? { previous_message_id: previous } : {}),
        ...sessionUserInput(message.entry, message.body.content),
        ...(timestamp === undefined ? {} : { sent_at: timestamp }),
      })
      continue
    }
    if (message.role !== "assistant") continue
    projections.push(assistantProjection(message.id, message.body, toolResults))
    const errorMessage = stringOf(message.body.errorMessage)
    if (errorMessage !== undefined && errorMessage.trim().length > 0) {
      projections.push({ kind: "error", messageId: message.id, text: errorMessage })
    }
  }
  return projections
}

function assistantProjection(
  messageId: string,
  body: Record<string, unknown>,
  toolResults: ReadonlyMap<string, { readonly resultText: string; readonly resultOk: boolean }>,
): TranscriptProjection {
  const content = body.content
  const textBlocks: string[] =
    typeof content === "string" && content.trim().length > 0 ? [content] : textBlocksOf(content)
  const reasoningBlocks: ProjectedReasoning[] = []
  const toolCalls: ProjectedToolCall[] = []
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block)) continue
      if (block.type === "thinking") {
        if (block.redacted === true) {
          reasoningBlocks.push({ redacted: true })
        } else {
          const thinking = stringOf(block.thinking)
          if (thinking !== undefined) reasoningBlocks.push(thinking)
        }
        continue
      }
      if (block.type !== "toolCall") continue
      const callId = stringOf(block.id)
      if (callId === undefined) continue
      const name = stringOf(block.name)
      const argsText = safeStringify(block.arguments)
      const result = toolResults.get(callId)
      toolCalls.push({
        callId,
        ...(name === undefined ? {} : { name }),
        ...(argsText === undefined ? {} : { argsText }),
        ...(result === undefined ? {} : { resultText: result.resultText, resultOk: result.resultOk }),
      })
    }
  }
  return { kind: "assistant", messageId, textBlocks, reasoningBlocks, toolCalls }
}

function textBlocksOf(content: unknown, keepBlank = false): string[] {
  if (!Array.isArray(content)) return []
  const texts: string[] = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== "text") continue
    const text = stringOf(block.text)
    if (text !== undefined && (keepBlank || text.trim().length > 0)) texts.push(text)
  }
  return texts
}

function safeStringify(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? undefined
  } catch {
    return String(value)
  }
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
