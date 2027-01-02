import { randomUUID } from "node:crypto"
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from "../fs/resilient"
import { join } from "node:path"

import { REFLECTION_PARK_PROBE_INTERVAL_MS, REFLECTION_PARK_RETRYABLE_STREAK } from "../reflection/park"
import {
  REFLECTION_SNAPSHOT_MAX_BYTES,
  captureCursorSnapshot,
  countCompletedSteps,
  deriveState,
  finalizeCursor,
  initialReflectionState,
  reflectedThroughByteOffset,
  type ReflectionSnapshot,
  type ReflectionTranscriptState,
} from "./cursor"
import {
  normalizeTranscriptEntry,
  projectTranscriptEntries,
  transcriptOriginOf,
  type TranscriptEntry,
  type TranscriptProjection,
} from "./entries"
import { withLocalJournalLock, JournalLockTimeoutError, type JournalLock } from "./lock"
import { syncJournalDirectory, syncJournalFile } from "./fsync"
import { TranscriptTailCache, isTranscriptEntry } from "./transcript-cache"

export { withLocalJournalLock, JournalLockTimeoutError, type JournalLock }

export type TranscriptJournalOptions = {
  readonly journalDir: string
  readonly now?: () => Date
  readonly lock?: JournalLock
  /** Byte budget for one reflection payload; the remainder is carried into later captures. */
  readonly snapshotMaxBytes?: number
  /** Replaces the state rename, so a test can simulate a rename the platform refuses. */
  readonly renameFile?: (from: string, to: string) => Promise<void>
  readonly warn?: (message: string, fields: Readonly<Record<string, unknown>>) => void
}

export type AppendResult = { readonly appended: number; readonly skipped: number }

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !("code" in error)) return undefined
  return typeof error.code === "string" ? error.code : undefined
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function nonNegativeInteger(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0
}

function optionalNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined
}

function parseState(raw: string | null): ReflectionTranscriptState {
  if (raw === null) return initialReflectionState()
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== "object") return initialReflectionState()
    const state = parsed as Record<string, unknown>
    const reflectedThroughByteOffset = optionalNonNegativeInteger(state.reflected_through_byte_offset)
    const unreflectedBytes = optionalNonNegativeInteger(state.unreflected_bytes)
    const consecutiveFailures = optionalNonNegativeInteger(state.consecutive_failures)
    const nextEligibleAt = optionalString(state.next_eligible_at)
    const transcriptPrunedAt = optionalString(state.transcript_pruned_at)
    return {
      ...(transcriptPrunedAt === undefined ? {} : { transcript_pruned_at: transcriptPrunedAt }),
      ...(unreflectedBytes === undefined ? {} : { unreflected_bytes: unreflectedBytes }),
      ...(consecutiveFailures === undefined ? {} : { consecutive_failures: consecutiveFailures }),
      ...(nextEligibleAt === undefined ? {} : { next_eligible_at: nextEligibleAt }),
      schema_version: "v3_assistant_steps",
      reflected_through_message_id: optionalString(state.reflected_through_message_id),
      ...(reflectedThroughByteOffset === undefined
        ? {}
        : { reflected_through_byte_offset: reflectedThroughByteOffset }),
      total_completed_steps: nonNegativeInteger(state.total_completed_steps),
      reflected_completed_steps: nonNegativeInteger(state.reflected_completed_steps),
      steps_since_last_successful_reflection: nonNegativeInteger(state.steps_since_last_successful_reflection),
      last_reflection_started_at: optionalString(state.last_reflection_started_at),
      last_reflection_succeeded_at: optionalString(state.last_reflection_succeeded_at),
      pending_compaction: typeof state.pending_compaction === "boolean" ? state.pending_compaction : undefined,
    }
  } catch {
    return initialReflectionState()
  }
}

export class TranscriptJournal {
  readonly transcriptPath: string
  readonly statePath: string
  readonly lockPath: string
  private readonly now: () => Date
  private readonly lock: JournalLock
  private readonly snapshotMaxBytes: number
  private readonly transcript: TranscriptTailCache
  /** state.json as last read or written by this store; a settle whose derived state equals it writes nothing. */
  private persistedStateJson?: string

  /**
   * Ensures the transcript file ends with a newline, truncating any torn last line.
   * This prevents the "missing final line break" bug (B) where new appends merge into the previous line.
   * Also handles the "torn final line" case (A) where incomplete records are ignored during reads.
   */
  private async ensureEndsWithNewline(): Promise<void> {
    try {
      const stats = await stat(this.transcriptPath)
      const raw = await readFile(this.transcriptPath, "utf8")
      if (!raw.endsWith("\n")) {
        // Truncate to the last complete line and add proper newline
        const lastNewlineIdx = raw.lastIndexOf("\n")
        const truncated = lastNewlineIdx >= 0 ? raw.slice(0, lastNewlineIdx + 1) : ""
        await writeFile(this.transcriptPath, truncated, "utf8")
      }
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error
    }
  }

  constructor(readonly options: TranscriptJournalOptions) {
    this.snapshotMaxBytes = options.snapshotMaxBytes ?? REFLECTION_SNAPSHOT_MAX_BYTES
    this.transcriptPath = join(options.journalDir, "transcript.jsonl")
    this.statePath = join(options.journalDir, "state.json")
    this.lockPath = join(options.journalDir, "state.lock")
    this.now = options.now ?? (() => new Date())
    this.lock = options.lock ?? withLocalJournalLock
    this.transcript = new TranscriptTailCache(this.transcriptPath)
  }

  /** Drops the in-memory rows; the journal on disk is untouched and the next read reloads it. */
  releaseCache(): void {
    this.transcript.release()
  }

  async reconcile(messages: readonly TranscriptProjection[], signal?: AbortSignal): Promise<AppendResult> {
    const capturedAt = this.now().toISOString()
    return this.append(
      messages.flatMap((message) => projectTranscriptEntries(message, capturedAt)),
      signal,
    )
  }

  /** A journal is created by its first entry: appending nothing to a journal that does not exist writes nothing (#9737). */
  async append(entries: readonly TranscriptEntry[], signal?: AbortSignal): Promise<AppendResult> {
    signal?.throwIfAborted()
    if (entries.length === 0 && !(await this.exists())) return { appended: 0, skipped: 0 }
    return this.locked(() => this.appendUnlocked(entries), signal)
  }

  async readEntries(): Promise<TranscriptEntry[]> {
    if (!(await this.exists())) return []
    return this.locked(() => this.readEntriesUnlocked())
  }

  async getState(): Promise<ReflectionTranscriptState> {
    if (!(await this.exists())) return deriveState(initialReflectionState(), [])
    return this.locked(async () => {
      const entries = await this.readEntriesUnlocked()
      const state = deriveState(await this.readStateUnlocked(), entries)
      await this.writeStateUnlocked(state, entries)
      return state
    })
  }

  async setPendingCompaction(pending: boolean): Promise<void> {
    await this.locked(async () => {
      const entries = await this.readEntriesUnlocked()
      const state = { ...(await this.readStateUnlocked()), pending_compaction: pending }
      await this.writeStateUnlocked(state, entries)
    })
  }

  async captureReflectionSnapshot(
    signal?: AbortSignal,
    options: { readonly maxBytes?: number } = {},
  ): Promise<ReflectionSnapshot | null> {
    signal?.throwIfAborted()
    if (!(await this.exists())) return null
    return this.locked(async () => {
      const entries = await this.readEntriesUnlocked()
      const state = deriveState(await this.readStateUnlocked(), entries)
      const snapshot = captureCursorSnapshot(entries.map(normalizeTranscriptEntry), state, {
        maxBytes: options.maxBytes ?? this.snapshotMaxBytes,
      })
      if (snapshot === null) return null
      signal?.throwIfAborted()
      await this.writeStateUnlocked({ ...state, last_reflection_started_at: this.now().toISOString() }, entries)
      return snapshot
    }, signal)
  }

  /**
   * Makes the journal durable WITHOUT the state lock (IC-11). Locking is unnecessary here —
   * transcript.jsonl is append-only and state.json is published by atomic rename, so fsync
   * races no writer — and it is harmful: the shutdown drain that calls this owns a 1500ms
   * budget, while the lock's acquisition wait alone is 5000ms, so a scanner holding state.lock
   * used to exhaust the whole drain. The signal is re-checked before each fsync so an aborted
   * flush STARTS no further I/O once the drain has returned.
   */
  async flush(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    // Read through a call so the check is re-evaluated after every await: abort can fire
    // between two fsyncs, which a narrowed property read would miss.
    const aborted = (): boolean => signal?.aborted ?? false
    await syncJournalFile(this.transcriptPath)
    if (aborted()) return
    await syncJournalFile(this.statePath)
    if (aborted()) return
    await syncJournalDirectory(this.options.journalDir)
  }

  /**
   * Lock-free tolerant read for identity-wide scanners (dream selection): never touches
   * state.lock, never creates files, and skips rows that do not parse — a torn trailing line
   * from a concurrent append is expected under a snapshot read, not corruption. Correctness
   * paths (reconcile, reflection cursors) keep using the locked readEntries().
   */
  async readEntriesSnapshot(): Promise<TranscriptEntry[]> {
    let raw: string
    try {
      await this.ensureEndsWithNewline()
      raw = await readFile(this.transcriptPath, "utf8")
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error
      return []
    }
    const entries: TranscriptEntry[] = []
    for (const line of raw.split("\n")) {
      if (line.trim().length === 0) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        if (error instanceof SyntaxError) continue
        throw error
      }
      if (isTranscriptEntry(parsed)) entries.push(parsed)
    }
    return entries
  }

  async backfillReflectionByteOffset(entries: readonly TranscriptEntry[]): Promise<ReflectionTranscriptState> {
    const state = await this.readStateUnlocked()
    await this.writeStateUnlocked(
      {
        ...state,
        reflected_through_byte_offset:
          state.reflected_through_byte_offset ??
          (state.reflected_through_message_id === undefined
            ? 0
            : reflectedThroughByteOffset(entries, state.reflected_through_message_id)),
      },
      entries,
    )
    return this.readStateUnlocked()
  }

  /** `ownFault`: false when the run failed for a reason outside this conversation, such as a dirty parent (#15415). */
  async recordReflectionFailure(ownFault = true): Promise<void> {
    await this.locked(async () => {
      const entries = await this.readEntriesUnlocked()
      const state = await this.readStateUnlocked()
      const failures = (state.consecutive_failures ?? 0) + 1
      // The breaker in park.ts counts failures in a row over all conversations, so one that succeeds in between keeps it
      // open. A conversation whose text fails every time has to slow down by itself.
      const delay =
        ownFault && failures >= REFLECTION_PARK_RETRYABLE_STREAK
          ? REFLECTION_PARK_PROBE_INTERVAL_MS
          : Math.min(300_000, 5_000 * 2 ** (failures - 1))
      await this.writeStateUnlocked(
        {
          ...state,
          consecutive_failures: failures,
          next_eligible_at: new Date(this.now().getTime() + delay).toISOString(),
        },
        entries,
      )
    })
  }

  async finalizeReflection(snapshot: ReflectionSnapshot, success: boolean): Promise<void> {
    await this.locked(async () => {
      const entries = await this.readEntriesUnlocked()
      const state = deriveState(await this.readStateUnlocked(), entries)
      await this.writeStateUnlocked(
        finalizeCursor(state, entries, snapshot, success, this.now().toISOString()),
        entries,
      )
    })
  }

  private async exists(): Promise<boolean> {
    try {
      return (await stat(this.options.journalDir)).isDirectory()
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false
      throw error
    }
  }

  private async locked<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted()
    await mkdir(this.options.journalDir, { recursive: true, mode: 0o700 })
    return this.lock(this.lockPath, task, signal)
  }

  private async appendUnlocked(entries: readonly TranscriptEntry[]): Promise<AppendResult> {
    const existing = await this.readEntriesUnlocked()
    const sourceIds = new Set(existing.map((entry) => entry.source_line_id))
    const fresh: TranscriptEntry[] = []
    let skipped = 0
    for (const entry of entries) {
      if (sourceIds.has(entry.source_line_id)) {
        skipped += 1
      } else {
        sourceIds.add(entry.source_line_id)
        fresh.push(
          entry.kind === "user" && entry.origin === undefined ? { ...entry, origin: transcriptOriginOf(entry) } : entry,
        )
      }
    }
    let allEntries: readonly TranscriptEntry[]
    if (fresh.length > 0) {
      await this.ensureEndsWithNewline()
      await appendFile(this.transcriptPath, `${fresh.map((entry) => JSON.stringify(entry)).join("\n")}\n`, "utf8")
      const grown = [...existing, ...fresh]
      await this.transcript.record(grown)
      allEntries = grown
    } else {
      allEntries = existing
    }
    const state = await this.readStateUnlocked()
    const rebuilt = existing.length === 0 && fresh.length > 0 && state.transcript_pruned_at !== undefined
    await this.writeStateUnlocked(rebuilt ? this.reanchorAfterPrune(state, allEntries) : state, allEntries)
    return { appended: fresh.length, skipped }
  }

  /**
   * A transcript removed by retention is rebuilt from the harness projection, which may be shorter
   * than the original: senpi's `getBranch()` after a compaction holds only the messages from the
   * compaction's first kept entry on. The reflected count is recomputed against the rebuilt rows. When
   * the anchor is no longer projected it lay before the kept window, so every rebuilt row is after it
   * and unreflected: the cursor restarts at the first row instead of clamping a stale count.
   */
  private reanchorAfterPrune(
    state: ReflectionTranscriptState,
    entries: readonly TranscriptEntry[],
  ): ReflectionTranscriptState {
    const { transcript_pruned_at: _prunedAt, reflected_through_byte_offset: _offset, ...rest } = state
    const anchor = state.reflected_through_message_id
    if (anchor === undefined) return rest
    let anchorIndex = -1
    for (const [index, entry] of entries.entries()) if (entry.source_message_id === anchor) anchorIndex = index
    if (anchorIndex >= 0) {
      return { ...rest, reflected_completed_steps: countCompletedSteps(entries.slice(0, anchorIndex + 1)) }
    }
    this.options.warn?.("journal anchor lost after prune", {
      journalDir: this.options.journalDir,
      reflectedThroughMessageId: anchor,
    })
    const { reflected_through_message_id: _anchor, ...unanchored } = rest
    return { ...unanchored, reflected_completed_steps: 0 }
  }

  private readEntriesUnlocked(): Promise<TranscriptEntry[]> {
    return this.transcript.read()
  }

  private async readStateUnlocked(): Promise<ReflectionTranscriptState> {
    try {
      const persisted = parseState(await readFile(this.statePath, "utf8"))
      this.persistedStateJson = JSON.stringify(persisted)
      return persisted
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        this.persistedStateJson = undefined
        return initialReflectionState()
      }
      throw error
    }
  }

  private async writeStateUnlocked(
    state: ReflectionTranscriptState,
    entries: readonly TranscriptEntry[],
  ): Promise<void> {
    const derived = deriveState(
      {
        ...state,
        ...(state.reflected_through_message_id !== undefined && state.reflected_through_byte_offset === undefined
          ? { reflected_through_byte_offset: reflectedThroughByteOffset(entries, state.reflected_through_message_id) }
          : {}),
      },
      entries,
    )
    // A no-op settle (nothing appended, counters unchanged) must not rewrite state.json: the
    // per-settle write was part of the omo#14351 mass-wake cost.
    const derivedJson = JSON.stringify(derived)
    if (derivedJson === this.persistedStateJson) return
    const temporaryPath = `${this.statePath}.tmp-${randomUUID()}`
    await writeFile(temporaryPath, `${JSON.stringify(derived, null, 2)}\n`, "utf8")
    try {
      await (this.options.renameFile ?? rename)(temporaryPath, this.statePath)
      this.persistedStateJson = derivedJson
    } catch (error) {
      // A refused rename must not strand the temporary copy beside state.json.
      try {
        await rm(temporaryPath, { force: true })
      } catch (cleanupError) {
        throw new AggregateError(
          [error, cleanupError],
          "state rename failed and its temporary file could not be removed",
        )
      }
      throw error
    }
  }
}
