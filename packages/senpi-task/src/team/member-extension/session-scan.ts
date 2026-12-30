import type { BigIntStats } from "node:fs"
import { open, readdir, stat, type FileHandle } from "node:fs/promises"
import { join } from "node:path"

const READ_CHUNK_BYTES = 64 * 1024
const ENVELOPE_MARKER = "<peer_message "
const ENVELOPE_MARKER_BYTES = new TextEncoder().encode(ENVELOPE_MARKER)
const MESSAGE_ID_PREFIX = 'messageId="'
const NEWLINE_BYTE = 0x0a
const BACKSLASH_BYTE = 0x5c
const UNICODE_ESCAPE_BYTE = 0x75

type FileCursor = {
  readonly ino: bigint
  verifiedOffset: number
  readonly knownMessageIds: Set<string>
}

export type SessionJsonlScanner = {
  contains(messageId: string): Promise<boolean>
  findPresent(messageIds: readonly string[]): Promise<ReadonlySet<string>>
}

// Detects whether a delivered peer_message envelope has landed in the member's session JSONL.
// This is the delivery ack the self-poller uses before committing a reservation.
export async function sessionJsonlContainsMessage(sessionDir: string, messageId: string): Promise<boolean> {
  return createSessionJsonlScanner(sessionDir).contains(messageId)
}

// Keeps one cursor per session file: the inode, the last verified newline-terminated byte offset and
// the envelope messageId values already seen. Unchanged history is never re-read; appended bytes
// are matched for every pending messageId in a single pass.
export function createSessionJsonlScanner(sessionDir: string): SessionJsonlScanner {
  const cursors = new Map<string, FileCursor>()
  const decoder = new TextDecoder("utf-8")
  const readBuffer = new Uint8Array(READ_CHUNK_BYTES)

  const resetCursor = (name: string, ino: bigint): FileCursor => {
    const cursor: FileCursor = { ino, verifiedOffset: 0, knownMessageIds: new Set() }
    cursors.set(name, cursor)
    return cursor
  }

  const inspectLine = (line: Uint8Array, knownMessageIds: Set<string>): void => {
    if (!lineMayContainEnvelope(line)) return
    let value: unknown
    try {
      value = JSON.parse(decoder.decode(line))
    } catch (error) {
      if (error instanceof SyntaxError) return
      throw error
    }
    collectEnvelopeMessageIds(value, knownMessageIds)
  }

  const readNewLines = async (handle: FileHandle, size: number, cursor: FileCursor): Promise<void> => {
    let position = cursor.verifiedOffset
    let carried: Uint8Array | null = null
    let carriedLength = 0
    while (position < size) {
      const requested = Math.min(readBuffer.byteLength, size - position)
      const { bytesRead } = await handle.read(readBuffer, 0, requested, position)
      if (bytesRead <= 0) break
      const chunk = readBuffer.subarray(0, bytesRead)
      let lineStart = 0
      while (lineStart < bytesRead) {
        const newlineAt = chunk.indexOf(NEWLINE_BYTE, lineStart)
        if (newlineAt === -1) {
          const tail = chunk.subarray(lineStart)
          carried = joinBytes(carried, carriedLength, tail)
          carriedLength += tail.byteLength
          break
        }
        const piece = chunk.subarray(lineStart, newlineAt)
        if (carried === null) {
          inspectLine(piece, cursor.knownMessageIds)
        } else {
          inspectLine(joinBytes(carried, carriedLength, piece), cursor.knownMessageIds)
          carried = null
          carriedLength = 0
        }
        cursor.verifiedOffset = position + newlineAt + 1
        lineStart = newlineAt + 1
      }
      position += bytesRead
    }
  }

  const scanFile = async (name: string, wanted: ReadonlySet<string>, found: Set<string>): Promise<void> => {
    const path = join(sessionDir, name)
    let info: BigIntStats
    try {
      info = await stat(path, { bigint: true })
    } catch (error) {
      if (isMissingPath(error)) {
        cursors.delete(name)
        return
      }
      throw error
    }
    let cursor = cursors.get(name)
    if (cursor === undefined || cursor.ino !== info.ino || info.size < BigInt(cursor.verifiedOffset)) {
      cursor = resetCursor(name, info.ino)
    }
    if (Number(info.size) > cursor.verifiedOffset) {
      let handle: FileHandle
      try {
        handle = await open(path, "r")
      } catch (error) {
        if (isMissingPath(error)) {
          cursors.delete(name)
          return
        }
        throw error
      }
      try {
        const opened = await handle.stat({ bigint: true })
        if (opened.ino !== cursor.ino || opened.size < BigInt(cursor.verifiedOffset)) {
          cursor = resetCursor(name, opened.ino)
        }
        const size = Number(opened.size)
        if (size > cursor.verifiedOffset) await readNewLines(handle, size, cursor)
      } finally {
        await handle.close()
      }
    }
    for (const messageId of wanted) {
      if (cursor.knownMessageIds.has(messageId)) found.add(messageId)
    }
  }

  const findPresent = async (messageIds: readonly string[]): Promise<ReadonlySet<string>> => {
    const wanted = new Set(messageIds)
    const found = new Set<string>()
    if (wanted.size === 0) return found

    let entries: string[]
    try {
      entries = (await readdir(sessionDir)).filter((name) => name.endsWith(".jsonl")).toSorted()
    } catch (error) {
      if (isMissingPath(error)) {
        cursors.clear()
        return found
      }
      throw error
    }

    const presentNames = new Set(entries)
    for (const name of cursors.keys()) {
      if (!presentNames.has(name)) cursors.delete(name)
    }
    for (const name of entries) {
      await scanFile(name, wanted, found)
      if (found.size === wanted.size) break
    }
    return found
  }

  return {
    contains: async (messageId) => (await findPresent([messageId])).has(messageId),
    findPresent,
  }
}

export function isMissingPath(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}

function joinBytes(carried: Uint8Array | null, carriedLength: number, tail: Uint8Array): Uint8Array {
  if (carried === null) return tail.slice()
  const joined = new Uint8Array(carriedLength + tail.byteLength)
  joined.set(carried, 0)
  joined.set(tail, carriedLength)
  return joined
}

// A decoded string can contain the envelope marker only if the raw JSON line has the literal
// marker or a \uXXXX escape (any marker character could be escaped that way).
function lineMayContainEnvelope(line: Uint8Array): boolean {
  return containsSequence(line, ENVELOPE_MARKER_BYTES) || containsUnicodeEscape(line)
}

function containsSequence(bytes: Uint8Array, sequence: Uint8Array): boolean {
  const first = sequence[0]
  if (first === undefined) return true
  let at = bytes.indexOf(first)
  while (at !== -1) {
    if (at + sequence.byteLength <= bytes.byteLength) {
      let offset = 1
      while (offset < sequence.byteLength && bytes[at + offset] === sequence[offset]) offset += 1
      if (offset === sequence.byteLength) return true
    }
    at = bytes.indexOf(first, at + 1)
  }
  return false
}

function containsUnicodeEscape(bytes: Uint8Array): boolean {
  let at = bytes.indexOf(BACKSLASH_BYTE)
  while (at !== -1) {
    if (bytes[at + 1] === UNICODE_ESCAPE_BYTE) return true
    at = bytes.indexOf(BACKSLASH_BYTE, at + 1)
  }
  return false
}

// Same rule as the previous value walk: only string values that hold both the envelope tag and
// messageId="<id>" match; object keys never do.
function collectEnvelopeMessageIds(value: unknown, knownMessageIds: Set<string>): void {
  if (typeof value === "string") {
    if (!value.includes(ENVELOPE_MARKER)) return
    let from = 0
    while (from < value.length) {
      const attributeAt = value.indexOf(MESSAGE_ID_PREFIX, from)
      if (attributeAt === -1) return
      const idStart = attributeAt + MESSAGE_ID_PREFIX.length
      const idEnd = value.indexOf('"', idStart)
      if (idEnd === -1) return
      knownMessageIds.add(value.slice(idStart, idEnd))
      from = idEnd + 1
    }
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectEnvelopeMessageIds(entry, knownMessageIds)
    return
  }
  if (!isRecord(value)) return
  for (const entry of Object.values(value)) collectEnvelopeMessageIds(entry, knownMessageIds)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
