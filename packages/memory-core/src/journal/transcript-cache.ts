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

function parseTranscriptRows(raw: string): TranscriptEntry[] {
  return raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const parsed: unknown = JSON.parse(line)
      if (!isTranscriptEntry(parsed)) throw new Error("Invalid transcript journal row")
      return parsed
    })
}

/**
 * The parsed rows of one transcript.jsonl, kept so steady-state settles (the mass-wake hot path,
 * omo#14351) pay no read. Every row of the session is held, so the owner decides how long a cache
 * stays resident and drops it with `release()` (code-yeongyu/senpi#8168); the next read reloads
 * from disk.
 */
export class TranscriptTailCache {
  private tail?: { readonly byteOffset: number; readonly mtimeMs: number; readonly entries: TranscriptEntry[] }

  constructor(private readonly transcriptPath: string) {}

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
      const tail = await this.readAppended(size, cached.byteOffset)
      if (tail !== undefined) {
        const entries = [...cached.entries, ...tail]
        this.tail = { byteOffset: size, mtimeMs, entries }
        return entries
      }
    }
    let raw: string
    try {
      raw = await readFile(this.transcriptPath, "utf8")
    } catch (error) {
      if (fsErrorCode(error) !== "ENOENT") throw error
      this.tail = undefined
      return []
    }
    const entries = parseTranscriptRows(raw)
    this.tail = { byteOffset: size, mtimeMs, entries }
    return entries
  }

  private async readAppended(size: number, byteOffset: number): Promise<readonly TranscriptEntry[] | undefined> {
    let handle: FileHandle | undefined
    try {
      handle = await open(this.transcriptPath, "r")
      const length = size - byteOffset
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, byteOffset)
      return parseTranscriptRows(buffer.subarray(0, bytesRead).toString("utf8"))
    } catch {
      return undefined
    } finally {
      await handle?.close().catch(() => {})
    }
  }
}
