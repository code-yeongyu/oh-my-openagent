import { open } from "node:fs/promises"

import {
  readLifecyclePendingWork,
  type PendingAsyncWork,
  type PendingWorkEvidence,
} from "../runners/pending-async-work"

const INITIAL_TAIL_BYTES = 64 * 1024

const BOOKKEEPING_CUSTOM_TYPES = new Set([
  "senpi.hooks.stop-state",
  "pi-rules.scan",
  "senpi-memory.session-binding",
  "rpc_client_message_admission",
  "rpc_effect",
  // The engine's lifecycle ledger rows (session-manager LIFECYCLE_ENTRY_TYPES): a graceful quit appends them after
  // the interrupted turn, so reading them as conversation would hide that turn from its continuation (#11856).
  "session-lifecycle",
  "work-custody",
  "child-lifecycle",
])

export async function sessionTailNeedsContinuation(sessionPath: string, ignoredUserPrompt?: string): Promise<boolean> {
  try {
    return tailNeedsContinuation(await readConversationTail(sessionPath), ignoredUserPrompt)
  } catch {
    return false
  }
}

// Why a re-joined IDLE session cannot continue on its own (senpi#3266): its last turn ENDED on an
// abort, or it never answered at all. `undefined` means the transcript leaves nothing blocking - a
// completed turn, or nothing readable enough to accuse (a torn or missing tail never flags).
export async function sessionTailContinuationBlocker(
  sessionPath: string,
): Promise<"aborted" | "unfinished" | undefined> {
  try {
    const tail = await readConversationTail(sessionPath)
    if (tail === undefined) return undefined
    const last = tail.lastMessage
    if (!messageNeedsContinuation(last)) return undefined
    return last.role === "assistant" && last.stopReason === "aborted" ? "aborted" : "unfinished"
  } catch {
    return undefined
  }
}

function tailNeedsContinuation(tail: ConversationTail | undefined, ignoredUserPrompt?: string): boolean {
  if (tail === undefined) return false
  if (tail.turnUser !== undefined && isIgnoredUserPrompt(tail.turnUser, ignoredUserPrompt)) return false
  return messageNeedsContinuation(tail.lastMessage)
}

function tailFinishedText(tail: ConversationTail | undefined): string | undefined {
  const last = tail?.lastMessage
  if (last === undefined || last.role !== "assistant" || last.stopReason !== "stop") return undefined
  if (messageNeedsContinuation(last) || !Array.isArray(last.content)) return undefined
  const text = last.content
    .filter(
      (part): part is { type: "text"; text: string } =>
        isRecord(part) && part.type === "text" && typeof part.text === "string",
    )
    .map((part) => part.text)
    .join("")
  return text.length > 0 ? text : undefined
}

function messageNeedsContinuation(message: SessionMessageEntry["message"]): boolean {
  if (message.role === "user") return true
  if (message.role === "toolResult") return true
  if (message.role !== "assistant") return false
  if (message.stopReason === "aborted") return true
  if (!Array.isArray(message.content)) return false
  return message.content.some((part) => isRecord(part) && part.type === "toolCall")
}

type TailVerdict =
  | { readonly kind: "message"; readonly message: SessionMessageEntry["message"]; readonly entryId?: string }
  | { readonly kind: "end"; readonly event: Record<string, unknown> }
  | { readonly kind: "lifecycle"; readonly work: PendingAsyncWork | undefined }
  | { readonly kind: "skip" }
  | { readonly kind: "stop" }

export type ConversationTail = {
  readonly lastMessage: SessionMessageEntry["message"]
  readonly turnUser?: SessionMessageEntry["message"]
  readonly entryId?: string
  readonly endEvent?: Record<string, unknown>
  // omo#10487: what the engine's durable `session-lifecycle` records written AFTER the last message say
  // about the child's own async work. Work any of them names as pending makes that message a turn held
  // on the work, an interim note, never the child's answer.
  readonly workEvidence: PendingWorkEvidence
}

export async function sessionTailReconciliation(
  sessionPath: string,
  ignoredUserPrompts: readonly string[] = [],
): Promise<
  | (ConversationTail & {
      readonly finishedText?: string
      /** The last turn ended cleanly without any text (omo#13383); a failed or stopped turn never does. */
      readonly endedSilently: boolean
      readonly needsContinuation: boolean
      readonly endsAtIgnoredUserPrompt: boolean
    })
  | undefined
> {
  try {
    const tail = await readConversationTail(sessionPath)
    if (tail === undefined) return undefined
    const finishedText = tailFinishedText(tail)
    const last = tail.lastMessage
    return {
      ...tail,
      finishedText,
      endedSilently:
        last.role === "assistant" &&
        last.stopReason === "stop" &&
        finishedText === undefined &&
        !messageNeedsContinuation(last),
      needsContinuation:
        tailNeedsContinuation(tail) && ignoredUserPrompts.every((prompt) => tailNeedsContinuation(tail, prompt)),
      endsAtIgnoredUserPrompt:
        tail.lastMessage.role === "user" &&
        ignoredUserPrompts.some((prompt) => isIgnoredUserPrompt(tail.lastMessage, prompt)),
    }
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT"))
      return undefined
    throw error
  }
}

// Walk back from the ACTUAL final non-empty JSONL record over bookkeeping entries to the last
// conversation turn. The nearest user message is the durable marker for whether this turn is our
// own already-delivered continuation, including when another host stop appended an aborted assistant
// row after it. Start with the normal 64 KiB tail and grow backwards whenever the window's complete
// records are exhausted (an oversized record, or a long bookkeeping run). Before the last message is
// found, an entry of an unknown type ends the walk undecided: it is never skipped to reinterpret an
// earlier user message as unanswered. Once the last message is known, the search for the turn's
// opening user message walks past every other row (a hook's custom_message, an extension's custom
// entry), so such a row can never hide our own continuation prompt. A malformed record throws at any
// point, which the caller reads as no continuation.
async function readConversationTail(sessionPath: string): Promise<ConversationTail | undefined> {
  const file = await open(sessionPath, "r")
  try {
    const size = (await file.stat()).size
    if (size === 0) return undefined
    let bytes = Math.min(size, INITIAL_TAIL_BYTES)
    let processedTailLines = 0
    let lastMessage: SessionMessageEntry["message"] | undefined
    let entryId: string | undefined
    let endEvent: Record<string, unknown> | undefined
    let workEvidence: PendingWorkEvidence = "unrecorded"
    const held = (): { readonly workEvidence: PendingWorkEvidence } => ({ workEvidence })
    for (;;) {
      const start = size - bytes
      const buffer = Buffer.allocUnsafe(bytes)
      const { bytesRead } = await file.read(buffer, 0, bytes, start)
      const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n")
      // A window that does not begin the file may begin mid-record; that record is re-read whole
      // once the window grows past its start.
      const complete = start === 0 ? lines : lines.slice(1)
      const newEnd = Math.max(0, complete.length - processedTailLines)
      for (let index = newEnd - 1; index >= 0; index -= 1) {
        const line = complete[index]?.trim() ?? ""
        if (line.length === 0) continue
        const verdict = classifyRecord(line)
        if (verdict.kind === "end" && endEvent === undefined) endEvent = verdict.event
        if (verdict.kind === "lifecycle" && lastMessage === undefined && typeof workEvidence === "string")
          workEvidence = verdict.work ?? "none-pending"
        if (verdict.kind === "message") {
          if (lastMessage === undefined) {
            lastMessage = verdict.message
            entryId = verdict.entryId
            if (!messageNeedsContinuation(lastMessage)) return { lastMessage, entryId, endEvent, ...held() }
          }
          if (verdict.message.role === "user") {
            return { lastMessage, turnUser: verdict.message, entryId, endEvent, ...held() }
          }
          if (verdict.message.role === "assistant" && !messageNeedsContinuation(verdict.message)) {
            return { lastMessage, entryId, endEvent, ...held() }
          }
        }
        if (verdict.kind === "stop" && lastMessage === undefined) return undefined
      }
      if (start === 0) return lastMessage === undefined ? undefined : { lastMessage, entryId, endEvent, ...held() }
      processedTailLines = complete.length
      bytes = Math.min(size, bytes * 2)
    }
  } finally {
    await file.close()
  }
}

function classifyRecord(line: string): TailVerdict {
  const parsed: unknown = JSON.parse(line)
  if (isSessionMessageEntry(parsed))
    return {
      kind: "message",
      message: parsed.message,
      ...(typeof parsed.id === "string" ? { entryId: parsed.id } : {}),
    }
  if (isRecord(parsed) && parsed.type === "agent_end") return { kind: "end", event: parsed }
  if (isRecord(parsed) && parsed.type === "custom" && isRecord(parsed.data) && parsed.data.type === "agent_end") {
    return { kind: "end", event: parsed.data }
  }
  // The engine's own lifecycle record (senpi's LifecycleLedger) rides the session file after a turn ends.
  if (isRecord(parsed) && parsed.type === "custom" && parsed.customType === "session-lifecycle")
    return { kind: "lifecycle", work: readLifecyclePendingWork(parsed.data) ?? undefined }
  if (isNamedBookkeepingEntry(parsed)) return { kind: "skip" }
  // A compaction shortens the next request, not the transcript: the turn before its row is still the last one. The
  // usage row is what a model call outside the conversation used, such as a compaction's (senpi#9672).
  if (isRecord(parsed) && (parsed.type === "usage" || parsed.type === "compaction")) return { kind: "skip" }
  return { kind: "stop" }
}

type SessionMessageEntry = {
  readonly type: "message"
  readonly id?: string
  readonly message: {
    readonly role?: string
    readonly content?: unknown
    readonly stopReason?: string
    readonly errorMessage?: string
  }
}

function isSessionMessageEntry(value: unknown): value is SessionMessageEntry {
  return isRecord(value) && value.type === "message" && isRecord(value.message)
}

function isNamedBookkeepingEntry(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === "custom" &&
    typeof value.customType === "string" &&
    BOOKKEEPING_CUSTOM_TYPES.has(value.customType)
  )
}

function isIgnoredUserPrompt(message: SessionMessageEntry["message"], ignoredUserPrompt: string | undefined): boolean {
  if (ignoredUserPrompt === undefined) return false
  if (message.content === ignoredUserPrompt) return true
  if (!Array.isArray(message.content) || message.content.length !== 1) return false
  const part = message.content[0]
  return isRecord(part) && part.type === "text" && part.text === ignoredUserPrompt
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
