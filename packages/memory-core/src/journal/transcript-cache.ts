import { Buffer, isUtf8 } from "node:buffer"
import { randomUUID } from "node:crypto"
import { dirname } from "node:path"
import { open, readFile, stat, writeFile, type FileHandle } from "../fs/resilient"
import { fsErrorCode } from "../fs/retry"

import type { TranscriptEntry } from "./entries"
import { syncJournalDirectory } from "./fsync"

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
  private tail?: {
    readonly byteOffset: number
    readonly mtimeMs: number
    readonly entries: TranscriptEntry[]
    readonly missingLF?: boolean
  }

  constructor(
    private readonly transcriptPath: string,
    private readonly warn: (message: string, fields: Readonly<Record<string, unknown>>) => void = console.warn,
  ) {}

  get separator(): string {
    return this.tail?.missingLF ? "\n" : ""
  }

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
    if (cached !== undefined && !cached.missingLF && size > cached.byteOffset) {
      const tail = await this.readAppended(size, cached.byteOffset)
      if (tail !== undefined) {
        const entries = [...cached.entries, ...tail]
        this.tail = { byteOffset: size, mtimeMs, entries }
        return entries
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
    const boundary = raw.lastIndexOf(10) + 1
    const entries = parseTranscriptRows(raw.toString("utf8", 0, boundary))
    const fragment = raw.subarray(boundary)
    if (fragment.length > 0) {
      try {
        if (!isUtf8(fragment)) throw new SyntaxError("Invalid UTF8")
        entries.push(...parseTranscriptRows(fragment.toString("utf8")))
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        await this.setAside(fragment, boundary)
        await this.record(entries)
        return entries
      }
    }
    this.tail = { byteOffset: size, mtimeMs, entries, missingLF: fragment.length > 0 }
    return entries
  }

  // Only locked readers reach this path. A snapshot may be seeing a write in progress.
  private async setAside(fragment: Buffer, boundary: number): Promise<void> {
    const savedPath = this.transcriptPath + ".cut-" + randomUUID()
    await writeFile(savedPath, fragment, { flag: "wx", mode: 0o600, flush: true })
    await syncJournalDirectory(dirname(savedPath))
    const handle = await open(this.transcriptPath, "r+")
    try {
      await handle.truncate(boundary)
    } finally {
      await handle.close()
    }
    this.warn("Incomplete transcript line set aside", { savedPath, bytes: fragment.length })
  }

  private async readAppended(size: number, byteOffset: number): Promise<readonly TranscriptEntry[] | undefined> {
    let handle: FileHandle | undefined
    try {
      handle = await open(this.transcriptPath, "r")
      const length = size - byteOffset
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, byteOffset)
      // Only a full read can establish the start and exact bytes of an unterminated line.
      if (bytesRead !== length || buffer.at(-1) !== 10) return undefined
      return parseTranscriptRows(buffer.toString("utf8"))
    } catch {
      return undefined
    } finally {
      await handle?.close().catch(() => {})
    }
  }
}
