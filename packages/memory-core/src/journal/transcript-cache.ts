import { Buffer } from "node:buffer"
import { open, readFile, stat, type FileHandle } from "../fs/resilient"
import { fsErrorCode } from "../fs/retry"

import type { TranscriptEntry } from "./entries"

export function isTranscriptEntry(value: unknown): value is TranscriptEntry {
  if (!value || typeof value !== "object") return false
  const row = value as Record<string, unknown>
  if (
    typeof row.kind !== "string" ||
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

function parseTranscriptRows(raw: string, tolerant: boolean): TranscriptEntry[] {
  if (tolerant) return parseTolerantRows(raw)
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line)
      if (!isTranscriptEntry(parsed)) throw new Error("Invalid transcript journal row")
      return parsed
    })
}

/** Snapshot rows: a line that does not parse (a torn append) or is not a transcript row is skipped. */
function parseTolerantRows(raw: string): TranscriptEntry[] {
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

const NEWLINE = 0x0a

/**
 * The parsed rows of one transcript.jsonl, kept so steady-state settles (the mass-wake hot path,
 * omo#14351) pay no read. Every row of the session is held, so the owner decides how long a cache
 * stays resident and drops it with `release()` (code-yeongyu/senpi#8168); the next read reloads
 * from disk.
 *
 * A `tolerant` cache serves lock-free snapshot reads that can race a concurrent append: it skips rows
 * that do not parse and keeps its offset at the last complete line, so a torn trailing line is read
 * again, whole, on the next call instead of being cached half-written (#11950).
 */
export class TranscriptTailCache {
  private tail?: { readonly byteOffset: number; readonly mtimeMs: number; readonly entries: TranscriptEntry[] }

  constructor(
    private readonly transcriptPath: string,
    private readonly options: { readonly tolerant?: boolean } = {},
  ) {}

  release(): void {
    this.tail = undefined
  }

  async record(entries: TranscriptEntry[]): Promise<void> {
    const appended = await stat(this.transcriptPath)
    this.tail = { byteOffset: appended.size, mtimeMs: appended.mtimeMs, entries }
  }

  async read(): Promise<TranscriptEntry[]> {
    let size: number
    let mtimeMs: number
    try {
      const stats = await stat(this.transcriptPath)
      size = stats.size
      mtimeMs = stats.mtimeMs
    } catch (error) {
      if (fsErrorCode(error) !== "ENOENT") throw error
      this.tail = undefined
      return []
    }
    // Growth reads the appended tail alone; a shrink (prune, rewrite, foreign writer) falls back
    // to the full load. Same size is only "unchanged" with the same mtime: a prune that regrows to
    // the old size is a new file.
    const cached = this.tail
    if (cached !== undefined && size === cached.byteOffset && mtimeMs === cached.mtimeMs) return cached.entries
    if (cached !== undefined && size > cached.byteOffset) {
      const appended = await this.readAppended(size, cached.byteOffset)
      if (appended !== undefined) {
        try {
          return this.extend(cached.entries, cached.byteOffset, appended, mtimeMs)
        } catch {
          // An appended tail that does not parse falls back to the full load below.
        }
      }
    }
    let raw: Buffer
    try {
      raw = await readFile(this.transcriptPath)
    } catch (error) {
      if (fsErrorCode(error) !== "ENOENT") throw error
      this.tail = undefined
      return []
    }
    return this.extend([], 0, raw, mtimeMs)
  }

  /**
   * Caches the rows of `bytes` (read at `byteOffset`) after `entries`. A strict cache takes every
   * byte; a tolerant one caches only through the last newline and returns any trailing partial line
   * parsed on its own, without moving the offset past it.
   */
  private extend(
    entries: readonly TranscriptEntry[],
    byteOffset: number,
    bytes: Buffer,
    mtimeMs: number,
  ): TranscriptEntry[] {
    const tolerant = this.options.tolerant === true
    const complete = tolerant ? bytes.lastIndexOf(NEWLINE) + 1 : bytes.length
    const cached = [...entries, ...parseTranscriptRows(bytes.subarray(0, complete).toString("utf8"), tolerant)]
    this.tail = { byteOffset: byteOffset + complete, mtimeMs, entries: cached }
    if (complete === bytes.length) return cached
    return [...cached, ...parseTranscriptRows(bytes.subarray(complete).toString("utf8"), tolerant)]
  }

  private async readAppended(size: number, byteOffset: number): Promise<Buffer | undefined> {
    let handle: FileHandle | undefined
    try {
      handle = await open(this.transcriptPath, "r")
      const length = size - byteOffset
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, byteOffset)
      return buffer.subarray(0, bytesRead)
    } catch {
      return undefined
    } finally {
      await handle?.close().catch(() => {})
    }
  }
}
