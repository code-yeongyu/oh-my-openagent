import { readFile, readdir, stat, open } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"
import { Buffer } from "node:buffer"

import {
  TranscriptJournal,
  captureCursorSnapshot,
  deriveState,
  initialReflectionState,
  isCanonicalEntry,
  searchTranscripts,
  type ReflectionTranscriptState,
  type SearchDocument,
  type TranscriptEntry,
} from "@oh-my-opencode/memory-core"

export interface DreamSelectionMode {
  readonly focus?: string
}

export interface DreamSelectorOptions {
  readonly transcriptsDir: string
  readonly currentConversationId?: string
  readonly autoSelectMax: number
  readonly autoSelectMaxBytes: number
  readonly now: () => Date
}

export {
  packDreamCandidates,
  rankDreamCandidates,
  scoreDreamCandidate,
  type DreamScoreInput,
  type DreamScoreOperands,
  type DreamScoredConversation,
  type DreamSelection,
} from "./dream-scoring"

import {
  compareConversationIds,
  packDreamCandidates,
  rankDreamCandidates,
  scoreDreamCandidate,
  type DreamScoredConversation,
  type DreamSelection,
} from "./dream-scoring"

export interface LoadedConversation {
  readonly conversationId: string
  readonly entries: readonly TranscriptEntry[]
  readonly stepsSinceLastSuccessfulReflection: number
  readonly reflectedThroughMessageId?: string
  readonly newestMessageId: string
  readonly lastActivity: string
  readonly totalBytes: number
}

export interface DreamUnreflectedHint {
  readonly conversationId: string
  readonly unreflectedBytes: number
  readonly transcriptMtimeMs: number
}

export interface DreamUnreflectedScan {
  readonly totalBytes: number
  readonly hints: readonly DreamUnreflectedHint[]
}

/** Recent-window size for automatic selection and its bounded backlog fallback. */
export function dreamCandidateLimit(autoSelectMax: number): number {
  return Math.max(autoSelectMax * 4, 8)
}

/**
 * The one cheap identity-wide pass: it stats each transcript and reads its small state file, and
 * parses a payload only for a legacy cursor or to isolate a torn tail. `hints` names the journals a
 * cursor cannot prove exhausted, so the automatic fallback can order its shortlist newest first
 * without scanning every journal body.
 */
export async function scanUnreflectedHints(options: DreamSelectorOptions): Promise<DreamUnreflectedScan> {
  const entries = await readdir(options.transcriptsDir, { withFileTypes: true }).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return []
    throw error
  })
  const journals = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => {
        const journalDir = join(options.transcriptsDir, entry.name)
        const transcript = await stat(join(journalDir, "transcript.jsonl"))
          .then((value) => ({ size: value.size, mtimeMs: value.mtimeMs }))
          .catch((error: unknown) => (errorCode(error) === "ENOENT" ? { size: 0, mtimeMs: 0 } : Promise.reject(error)))
        const state = await readReflectionState(join(journalDir, "state.json"), [])
        const transcriptPath = join(journalDir, "transcript.jsonl")
        const offset = state.reflected_through_byte_offset
        const staleCursor =
          offset !== undefined &&
          (offset > transcript.size || (state.reflected_through_message_id === undefined && transcript.size > 0))
        let unreflectedBytes: number
        let provenExhausted: boolean
        if (offset !== undefined && !staleCursor) {
          unreflectedBytes = Math.max(0, transcript.size - offset)
          provenExhausted = unreflectedBytes === 0
        } else if (staleCursor) {
          // A stale cursor is not proof of exhaustion, but reading the whole payload to correct it
          // would turn a previously stat-only row into an unbounded scan. Count the file size as a
          // conservative hint; selection reads one payload and the live capture revalidates it.
          unreflectedBytes = transcript.size
          provenExhausted = transcript.size === 0
        } else if (transcript.size > 0 && !(await transcriptHasCompleteTail(transcriptPath, transcript.size))) {
          // A crash-torn final append is not a durable row. Count only the complete rows and leave
          // the cursor untouched; the fire skips this journal before strict capture.
          const journalEntries = await new TranscriptJournal({ journalDir }).readEntriesSnapshot()
          const snapshot = captureCursorSnapshot(journalEntries, state)
          unreflectedBytes = snapshot === null ? 0 : conversationByteLength(snapshot.entries)
          provenExhausted = snapshot === null
        } else {
          // Legacy journals are parsed once; preserve the old payload-byte semantics for this probe
          // while publishing the offset for all subsequent fires.
          const journal = new TranscriptJournal({ journalDir })
          const journalEntries = await journal.readEntriesSnapshot()
          const backfilled = await journal.backfillReflectionByteOffset(journalEntries)
          const snapshot = captureCursorSnapshot(journalEntries, backfilled)
          unreflectedBytes = snapshot === null ? 0 : conversationByteLength(snapshot.entries)
          provenExhausted = snapshot === null
        }
        return {
          hint: { conversationId: entry.name, unreflectedBytes, transcriptMtimeMs: transcript.mtimeMs },
          provenExhausted,
        }
      }),
  )
  return {
    totalBytes: journals.reduce((total, journal) => total + journal.hint.unreflectedBytes, 0),
    hints: journals.filter((journal) => !journal.provenExhausted).map((journal) => journal.hint),
  }
}

export async function computeUnreflectedVolumeFast(options: DreamSelectorOptions): Promise<number> {
  return (await scanUnreflectedHints(options)).totalBytes
}

export async function computeUnreflectedVolume(options: DreamSelectorOptions): Promise<number> {
  const conversations = await loadConversations(options.transcriptsDir)
  return conversations.reduce((total, conversation) => total + conversation.totalBytes, 0)
}

export async function selectDreamConversations(
  options: DreamSelectorOptions,
  mode: DreamSelectionMode = {},
): Promise<DreamSelection> {
  return selectLoadedConversations(
    await loadConversations(options.transcriptsDir, dreamCandidateLimit(options.autoSelectMax)),
    options,
    mode,
  )
}

export async function selectRecentDreamConversations(
  options: DreamSelectorOptions,
  recentN: number,
  mode: DreamSelectionMode = {},
): Promise<DreamSelection> {
  const recent = (await loadConversations(options.transcriptsDir))
    .sort((left, right) => {
      const activity = Date.parse(right.lastActivity) - Date.parse(left.lastActivity)
      return activity === 0 ? compareConversationIds(left.conversationId, right.conversationId) : activity
    })
    .slice(0, recentN)
  return selectLoadedConversations(recent, options, mode)
}

export function selectLoadedConversations(
  conversations: readonly LoadedConversation[],
  options: DreamSelectorOptions,
  mode: DreamSelectionMode,
): DreamSelection {
  const targetBytes = options.autoSelectMaxBytes / options.autoSelectMax
  const now = options.now()
  const candidates = conversations.map((conversation): DreamScoredConversation => {
    const scored = scoreDreamCandidate({
      searchMatchCount: countSearchMatches(conversation, mode.focus),
      stepsSinceLastSuccessfulReflection: conversation.stepsSinceLastSuccessfulReflection,
      lastActivity: conversation.lastActivity,
      distinctSourceCount: new Set(conversation.entries.map((entry) => entry.source_message_id)).size,
      totalBytes: conversation.totalBytes,
      targetBytes,
      isCurrent: conversation.conversationId === options.currentConversationId,
      newestMessageCovered: conversation.reflectedThroughMessageId === conversation.newestMessageId,
      now,
    })
    return {
      conversationId: conversation.conversationId,
      totalBytes: conversation.totalBytes,
      lastActivityMs: Date.parse(conversation.lastActivity),
      ...scored,
    }
  })
  return packDreamCandidates(rankDreamCandidates(candidates), {
    maxConversations: options.autoSelectMax,
    maxBytes: options.autoSelectMaxBytes,
  })
}

/**
 * One bounded backlog step after automatic selection captured no snapshots. Only hinted journals
 * are loaded (never every payload), the shortlist is the same size as the ordinary recent window,
 * and the shared ranker/packer still decides the final ids and byte budget.
 */
export async function selectUnreflectedFallbackConversations(
  options: DreamSelectorOptions,
  hints: readonly DreamUnreflectedHint[],
  exclude: readonly string[] = [],
  mode: DreamSelectionMode = {},
): Promise<DreamSelection> {
  const excluded = new Set(exclude)
  const shortlist = hints
    .filter((hint) => hint.unreflectedBytes > 0 && !excluded.has(hint.conversationId))
    .sort(
      (left, right) =>
        right.transcriptMtimeMs - left.transcriptMtimeMs ||
        compareConversationIds(left.conversationId, right.conversationId),
    )
    .slice(0, dreamCandidateLimit(options.autoSelectMax))
  const loaded = await Promise.all(
    shortlist.map((hint) => loadConversation(options.transcriptsDir, hint.conversationId)),
  )
  return selectLoadedConversations(
    loaded.filter((conversation): conversation is LoadedConversation => conversation !== null),
    options,
    mode,
  )
}

export async function loadConversations(
  transcriptsDir: string,
  candidateLimit?: number,
): Promise<LoadedConversation[]> {
  const entries = await readdir(transcriptsDir, { withFileTypes: true }).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return []
    throw error
  })
  const names = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort(compareConversationIds)
  // The upstream window: a cursor at or past the transcript end is exhausted unless the cursor is
  // stale. A stale cursor past the end, or a cursor without its message anchor, is not exhaustion:
  // the journal was rebuilt shorter or the anchor was lost, and the live capture must decide.
  const rankedNames =
    candidateLimit === undefined
      ? names
      : (
          await Promise.all(
            names.map(async (conversationId) => {
              const journalDir = join(transcriptsDir, conversationId)
              const transcript = await stat(join(journalDir, "transcript.jsonl"))
                .then((value) => ({ size: value.size, mtimeMs: value.mtimeMs }))
                .catch(() => ({ size: 0, mtimeMs: 0 }))
              const state = await readReflectionState(join(journalDir, "state.json"), [])
              const offset = state.reflected_through_byte_offset
              const staleCursor =
                offset !== undefined &&
                (offset > transcript.size || (state.reflected_through_message_id === undefined && transcript.size > 0))
              const exhausted =
                transcript.size === 0 || (offset !== undefined && !staleCursor && transcript.size <= offset)
              return { conversationId, mtimeMs: transcript.mtimeMs, exhausted }
            }),
          )
        )
          .filter((entry) => !entry.exhausted)
          .sort(
            (left, right) =>
              right.mtimeMs - left.mtimeMs || compareConversationIds(left.conversationId, right.conversationId),
          )
          .slice(0, candidateLimit)
          .map((entry) => entry.conversationId)
  const conversations = await Promise.all(
    rankedNames.map((conversationId) => loadConversation(transcriptsDir, conversationId)),
  )
  return conversations.filter((conversation): conversation is LoadedConversation => conversation !== null)
}

async function loadConversation(transcriptsDir: string, conversationId: string): Promise<LoadedConversation | null> {
  const journalDir = join(transcriptsDir, conversationId)
  const transcriptPath = join(journalDir, "transcript.jsonl")
  const transcriptSize = await stat(transcriptPath)
    .then((value) => value.size)
    .catch((error: unknown) => (errorCode(error) === "ENOENT" ? 0 : Promise.reject(error)))
  const incomplete = !(await transcriptHasCompleteTail(transcriptPath, transcriptSize))
  // Snapshot read (lock-free, torn-tail tolerant): this scan walks EVERY journal of the
  // identity, so taking each state.lock here starved active sessions' reconciles and the
  // shutdown drain that share those locks.
  const journalEntries = await new TranscriptJournal({ journalDir }).readEntriesSnapshot()
  let state = await readReflectionState(join(journalDir, "state.json"), journalEntries)
  if (state.reflected_through_byte_offset === undefined && !incomplete) {
    state = await new TranscriptJournal({ journalDir }).backfillReflectionByteOffset(journalEntries)
  }
  const snapshot = captureCursorSnapshot(journalEntries, state)
  const newest = journalEntries.findLast(isCanonicalEntry)
  if (snapshot === null || newest === undefined) return null
  return {
    conversationId,
    entries: journalEntries,
    stepsSinceLastSuccessfulReflection: state.steps_since_last_successful_reflection,
    reflectedThroughMessageId: state.reflected_through_message_id,
    newestMessageId: newest.source_message_id,
    lastActivity: newest.captured_at,
    totalBytes: conversationByteLength(snapshot.entries),
  }
}

/** A durable transcript ends with a newline; re-stat so an append during the probe isolates it. */
async function transcriptHasCompleteTail(transcriptPath: string, size: number): Promise<boolean> {
  if (size === 0) {
    const after = await stat(transcriptPath).catch((error: unknown) =>
      errorCode(error) === "ENOENT" ? undefined : Promise.reject(error),
    )
    return after === undefined || after.size === 0
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(transcriptPath, "r")
    const buffer = Buffer.alloc(1)
    const { bytesRead } = await handle.read(buffer, 0, 1, size - 1)
    if (bytesRead !== 1 || buffer[0] !== 0x0a) return false
    const after = await stat(transcriptPath).catch((error: unknown) =>
      errorCode(error) === "ENOENT" ? undefined : Promise.reject(error),
    )
    return after?.size === size
  } catch (error) {
    if (errorCode(error) === "ENOENT") return true
    throw error
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Cheap pre-capture guard: the strict reader would reject a crash-torn final append. */
export async function isIncompleteJournal(transcriptsDir: string, conversationId: string): Promise<boolean> {
  const transcriptPath = join(transcriptsDir, conversationId, "transcript.jsonl")
  const size = await stat(transcriptPath)
    .then((value) => value.size)
    .catch((error: unknown) => (errorCode(error) === "ENOENT" ? 0 : Promise.reject(error)))
  return !(await transcriptHasCompleteTail(transcriptPath, size))
}

async function readReflectionState(
  statePath: string,
  entries: readonly TranscriptEntry[],
): Promise<ReflectionTranscriptState> {
  let parsed: unknown
  try {
    parsed = JSON.parse(await readFile(statePath, "utf8"))
  } catch (error) {
    if (errorCode(error) !== "ENOENT" && !(error instanceof SyntaxError)) throw error
  }
  const value = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {}
  const reflectedThrough =
    typeof value.reflected_through_message_id === "string" && value.reflected_through_message_id.length > 0
      ? value.reflected_through_message_id
      : undefined
  const reflectedSteps =
    typeof value.reflected_completed_steps === "number" &&
    Number.isInteger(value.reflected_completed_steps) &&
    value.reflected_completed_steps >= 0
      ? value.reflected_completed_steps
      : 0
  const reflectedOffset =
    typeof value.reflected_through_byte_offset === "number" &&
    Number.isInteger(value.reflected_through_byte_offset) &&
    value.reflected_through_byte_offset >= 0
      ? value.reflected_through_byte_offset
      : undefined
  return deriveState(
    {
      ...initialReflectionState(),
      ...(reflectedThrough === undefined ? {} : { reflected_through_message_id: reflectedThrough }),
      ...(reflectedOffset === undefined ? {} : { reflected_through_byte_offset: reflectedOffset }),
      reflected_completed_steps: reflectedSteps,
    },
    entries,
  )
}

function conversationByteLength(entries: readonly TranscriptEntry[]): number {
  const text = entries
    .map((entry) => {
      const fields: string[] = []
      if ("text" in entry) fields.push(entry.text)
      if (entry.kind === "tool_call" && entry.argsText !== undefined) fields.push(entry.argsText)
      if (entry.kind === "tool_call" && entry.resultText !== undefined) fields.push(entry.resultText)
      return fields.join("\n")
    })
    .filter((entry) => entry.length > 0)
    .join("\n")
  return Buffer.byteLength(text, "utf8")
}

function countSearchMatches(conversation: LoadedConversation, focus: string | undefined): number {
  if (focus === undefined || focus.trim().length === 0) return 0
  return searchTranscripts(
    { listConversations: () => [{ id: conversation.conversationId, messages: searchDocuments(conversation) }] },
    focus,
    { conversationId: conversation.conversationId, limit: 10 },
  ).length
}

function searchDocuments(conversation: LoadedConversation): SearchDocument[] {
  const grouped = new Map<string, TranscriptEntry[]>()
  for (const entry of conversation.entries) {
    const group = grouped.get(entry.source_message_id) ?? []
    group.push(entry)
    grouped.set(entry.source_message_id, group)
  }
  return [...grouped].map(([messageId, entries]) => {
    const textEntries = entries.filter((entry) => entry.kind !== "tool_call")
    const tools = entries.filter((entry) => entry.kind === "tool_call")
    const content = textEntries
      .filter((entry) => entry.kind !== "reasoning")
      .map((entry) => entry.text)
      .join("\n")
    const reasoning = textEntries
      .filter((entry) => entry.kind === "reasoning")
      .map((entry) => entry.text)
      .join("\n")
    return {
      id: messageId,
      conversationId: conversation.conversationId,
      date: entries.at(-1)?.captured_at,
      messageType: entries[0]?.kind,
      content,
      reasoning,
      toolCalls: tools.map((entry) => ({ name: entry.name, arguments: entry.argsText })),
      toolReturn: tools
        .map((entry) => entry.resultText)
        .filter((text) => text !== undefined)
        .join("\n"),
    }
  })
}

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}
