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
  catchUpSession(eventCtx: unknown): Promise<AppendResult>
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

  const catchUpSession = (eventCtx: unknown) => reconcile(eventCtx, "full")
  const reconcileSession = (eventCtx: unknown, signal?: AbortSignal) => reconcile(eventCtx, "current", signal)

  async function reconcile(eventCtx: unknown, branch: "full" | "current", signal?: AbortSignal): Promise<AppendResult> {
    const surface = await readBranchSurface(eventCtx, branch)
    if (surface === undefined) return NOOP_APPEND
    try {
      return await journalFor(surface.sessionId).reconcile(
        projectSessionEntries(surface.entries, surface.currentIds),
        signal,
      )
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
    catchUpSession,
    reconcileSession,
    register(pi) {
      pi.on("session_start", (_payload, eventCtx) => catchUpSession(eventCtx))
      pi.on("agent_settled", (_payload, eventCtx) => reconcileSession(eventCtx))
    },
  }
}

interface BranchSurface {
  readonly sessionId: string
  readonly entries: readonly unknown[]
  readonly currentIds?: ReadonlySet<string>
}

export async function readBranchSurface(
  eventCtx: unknown,
  branch: "full" | "current" = "current",
): Promise<BranchSurface | undefined> {
  if (!isRecord(eventCtx)) return undefined
  const manager = eventCtx.sessionManager
  if (!isRecord(manager)) return undefined
  // Only opening a session needs entries outside the last compaction window.
  const getBranch = manager.getBranch
  const full = branch === "full" ? manager.getFullBranch : undefined
  const getSessionId = manager.getSessionId
  if (typeof getBranch !== "function" || typeof getSessionId !== "function") return undefined
  const sessionId: unknown = Reflect.apply(getSessionId, manager, [])
  // An explicit leaf makes getBranch read the whole path too. Pin only the full read.
  const leaf =
    typeof full === "function" && typeof manager.getLeafId === "function"
      ? Reflect.apply(manager.getLeafId, manager, [])
      : undefined
  const current: unknown = await Reflect.apply(getBranch, manager, [undefined, { withoutImages: true }])
  if (!Array.isArray(current) || typeof sessionId !== "string" || !sessionId) return undefined
  if (typeof full !== "function") return { sessionId, entries: current }
  const entries: unknown = await Reflect.apply(full, manager, [leaf ?? undefined, { withoutImages: true }])
  if (!Array.isArray(entries)) return { sessionId, entries: current }
  const currentIds = new Set<string>()
  for (const entry of current) {
    if (isRecord(entry) && typeof entry.id === "string") currentIds.add(entry.id)
  }
  return { sessionId, entries, currentIds }
}

interface SessionMessage {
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
export function sessionMessages(entries: readonly unknown[]): SessionMessage[] {
  const messages: SessionMessage[] = []
  for (const entry of entries) {
    if (!isRecord(entry) || (entry.type !== "message" && entry.type !== "custom_message")) continue
    const body = entry.type === "custom_message" ? entry : isRecord(entry.message) ? entry.message : {}
    if (EXCLUDED_CUSTOM_TYPES.has(stringOf(body.customType) ?? "")) continue
    const role = entry.type === "custom_message" ? "custom" : (stringOf(body.role) ?? "unknown")
    messages.push({ id: stringOf(entry.id), role, body, entry })
  }
  return messages
}

export function projectSessionEntries(
  entries: readonly unknown[],
  currentIds?: ReadonlySet<string>,
): TranscriptProjection[] {
  const toolResults = new Map<string, { readonly resultText: string; readonly resultOk: boolean }>()
  const messages = sessionMessages(entries)
  const projections: TranscriptProjection[] = []
  // Providers can reuse call IDs. Walk backwards so each call consumes only its own following result.
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.id === undefined) continue
    if (message.role === "toolResult") {
      const toolCallId = stringOf(message.body.toolCallId)
      if (toolCallId !== undefined) {
        toolResults.set(toolCallId, {
          resultText: textBlocksOf(message.body.content).join("\n"),
          resultOk: message.body.isError !== true,
        })
      }
      continue
    }
    if (message.role === "user") {
      const previous = messages[index - 1]?.id
      // Keep adjacency within each history, without adding an old lead to the live window.
      const sameWindow = previous && (!currentIds || currentIds.has(previous) === currentIds.has(message.id))
      const timestamp = sentAt(message.body.timestamp, message.entry.timestamp)
      projections.push({
        kind: "user",
        messageId: message.id,
        ...(sameWindow ? { previous_message_id: previous } : {}),
        ...sessionUserInput(message.entry, message.body.content),
        ...(timestamp === undefined ? {} : { sent_at: timestamp }),
      })
      continue
    }
    if (message.role !== "assistant") continue
    const errorMessage = stringOf(message.body.errorMessage)
    if (errorMessage !== undefined && errorMessage.trim().length > 0) {
      projections.push({ kind: "error", messageId: message.id, text: errorMessage })
    }
    projections.push(assistantProjection(message.id, message.body, toolResults))
  }
  projections.reverse()
  if (!currentIds) return projections
  return projections.map((row) => (currentIds.has(row.messageId) ? row : { ...row, recovered: true }))
}

function assistantProjection(
  messageId: string,
  body: Record<string, unknown>,
  toolResults: Map<string, { readonly resultText: string; readonly resultOk: boolean }>,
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
      toolResults.delete(callId)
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
