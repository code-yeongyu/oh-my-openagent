import { Buffer, isUtf8 } from "node:buffer"
import { randomUUID } from "node:crypto"
import { dirname } from "node:path"
import { open, readFile, rename, rm, stat, writeFile, type FileHandle, type Stats } from "../fs/resilient"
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
    readonly file: Stats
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
    this.tail = { file: await stat(this.transcriptPath), entries }
  }

  async read(): Promise<TranscriptEntry[]> {
    let file: Stats
    try {
      file = await stat(this.transcriptPath)
    } catch (error) {
      if (fsErrorCode(error) !== "ENOENT") throw error
      this.tail = undefined
      return []
    }
    // A repair can replace the last cached row and grow past the old offset in one lock hold.
    // Only the original file can extend the cached prefix.
    const cached = this.tail
    if (
      cached &&
      file.ino !== 0 &&
      file.dev === cached.file.dev &&
      file.ino === cached.file.ino &&
      file.birthtimeMs === cached.file.birthtimeMs
    ) {
      if (file.size === cached.file.size && file.mtimeMs === cached.file.mtimeMs) return cached.entries
      if (!cached.missingLF && file.size > cached.file.size) {
        const tail = await this.readAppended(file.size, cached.file.size)
        if (tail !== undefined) {
          const entries = [...cached.entries, ...tail]
          this.tail = { file, entries }
          return entries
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
    const boundary = raw.lastIndexOf(10) + 1
    const entries = parseTranscriptRows(raw.toString("utf8", 0, boundary))
    const fragment = raw.subarray(boundary)
    if (fragment.length > 0) {
      try {
        if (!isUtf8(fragment)) throw new SyntaxError("Invalid UTF8")
        entries.push(...parseTranscriptRows(fragment.toString("utf8")))
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error
        await this.setAside(raw.subarray(0, boundary), fragment)
        await this.record(entries)
        return entries
      }
    }
    this.tail = { file, entries, missingLF: fragment.length > 0 }
    return entries
  }

  // Only locked readers reach this path. A snapshot may be seeing a write in progress.
  private async setAside(prefix: Buffer, fragment: Buffer): Promise<void> {
    const savedPath = this.transcriptPath + ".cut-" + randomUUID()
    const dir = dirname(savedPath)
    const options = { flag: "wx", mode: 0o600, flush: true }
    await writeFile(savedPath, fragment, options)
    await syncJournalDirectory(dir)

    const temp = this.transcriptPath + ".repair-" + randomUUID()
    try {
      await writeFile(temp, prefix, options)
      await rename(temp, this.transcriptPath)
    } catch (error) {
      await rm(temp, { force: true })
      throw error
    }
    this.warn("Incomplete transcript line set aside", { savedPath, bytes: fragment.length })
    await syncJournalDirectory(dir)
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
