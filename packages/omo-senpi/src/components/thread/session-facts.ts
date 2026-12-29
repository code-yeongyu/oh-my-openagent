import { closeSync, fstatSync, openSync, readSync } from "node:fs"
import { open, type FileHandle } from "node:fs/promises"

/** How many bytes each end of a session file is read for its facts: listing never reads a whole transcript. */
export const SESSION_FACTS_WINDOW_BYTES = 64 * 1024

/** Largest final JSONL entry read to prove the newest timestamp; larger entries make activity unknown. */
export const SESSION_FACTS_LAST_LINE_MAX_BYTES = SESSION_FACTS_WINDOW_BYTES * 4

/** A thread with no name is shown by the start of its first user message, cut to this many characters. */
export const THREAD_TITLE_MAX_CHARS = 60

export type SessionFacts = {
  readonly durable_id: string
  readonly cwd: string
  readonly created_at: string
  readonly updated_at: string | null
  /** The last `session_info` name (`/name`, `set_session_name`), or `null` when none was set or it was cleared. */
  readonly name: string | null
  readonly first_user_text: string | null
  /** The newest `session_archived` entry (senpi `set_session_archived`) archived the thread. */
  readonly archived?: true
}

/** senpi's `custom` entry type that carries a session's archived flag. */
const SESSION_ARCHIVED_CUSTOM_TYPE = "session_archived"

export type JsonRecord = Record<string, unknown>

type SessionRead = (fd: number, buffer: Buffer, offset: number, length: number, position: number) => number

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function messageText(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .flatMap((part) => (isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []))
    .join(" ")
}

/** The display title of a thread: its name, else the first user message's opening; never its id. */
export function threadTitle(name: string | null | undefined, firstUserText: string | null | undefined): string | null {
  const explicit = name?.trim()
  if (explicit !== undefined && explicit.length > 0) return explicit
  const text = firstUserText?.replace(/\s+/g, " ").trim()
  if (text === undefined || text.length === 0) return null
  return [...text].slice(0, THREAD_TITLE_MAX_CHARS).join("")
}

/** Each line of a session JSONL that parses as an object; `dropFirst`/`dropLast` discard lines a window may have cut. */
export function parseSessionLines(text: string, dropFirst = false, dropLast = false): JsonRecord[] {
  const lines = text.split("\n")
  if (dropFirst) lines.shift()
  if (dropLast) lines.pop()
  return lines.flatMap((line) => {
    if (line.trim().length === 0) return []
    try {
      const parsed: unknown = JSON.parse(line)
      return isRecord(parsed) ? [parsed] : []
    } catch {
      return []
    }
  })
}

export type SessionEntrySummary = {
  /** The first `session` entry naming an id. */
  readonly header: JsonRecord | null
  /** The last `session_info` name; a later `session_info` without one clears it. */
  readonly name: string | null
  readonly first_user_text: string | null
  /** The newest entry timestamp, `""` when no entry carries one. */
  readonly newest_timestamp: string
  /** The last `session_archived` entry's flag; false when none was written. */
  readonly archived: boolean
}

type EntryFacts = {
  name: string | null
  first_user_text: string | null
  archived: boolean
}

function applyEntryFacts(entry: JsonRecord, state: EntryFacts): void {
  if (entry.type === "custom" && entry.customType === SESSION_ARCHIVED_CUSTOM_TYPE)
    state.archived = isRecord(entry.data) && entry.data.archived === true
  if (entry.type === "session_info")
    state.name = typeof entry.name === "string" && entry.name.trim().length > 0 ? entry.name.trim() : null
  if (
    state.first_user_text === null &&
    entry.type === "message" &&
    isRecord(entry.message) &&
    entry.message.role === "user"
  ) {
    const text = messageText(entry.message.content).trim()
    if (text.length > 0) state.first_user_text = text
  }
}

/** One pass over session entries in file order: the rules every reader of a session file shares. */
export function summarizeSessionEntries(entries: readonly JsonRecord[]): SessionEntrySummary {
  let header: JsonRecord | null = null
  let newest = ""
  const state: EntryFacts = { name: null, first_user_text: null, archived: false }
  for (const entry of entries) {
    applyEntryFacts(entry, state)
    if (header === null && entry.type === "session" && typeof entry.id === "string") header = entry
    if (typeof entry.timestamp === "string" && entry.timestamp > newest) newest = entry.timestamp
  }
  return { header, ...state, newest_timestamp: newest }
}

function finalEntryTimestamp(line: Buffer | null): string | null {
  if (line === null) return null
  try {
    const entry: unknown = JSON.parse(line.toString("utf8"))
    return isRecord(entry) && typeof entry.timestamp === "string" && entry.timestamp.length > 0 ? entry.timestamp : null
  } catch {
    return null
  }
}

/** One read the window rules need: `length` bytes at `position`. */
type WindowRequest = { readonly position: number; readonly length: number }

/** What a driver read for a WindowRequest: a buffer of the requested length and how much of it was read. */
type WindowBytes = { readonly buffer: Buffer; readonly bytesRead: number }

const N_INFO = Buffer.from("session_info")
const N_ARCH = Buffer.from("session_archived")
const N_USER = Buffer.from("user")
const N_UNI = Buffer.from([0x5c, 0x75, 0x30, 0x30])

/** Reusable scratch buffer for synchronous `readSessionFacts`; guarded against re-entrant custom `read` callbacks. */
const SYNC_SCRATCH = Buffer.allocUnsafe(SESSION_FACTS_WINDOW_BYTES + 1)
let syncScratchInUse = false

/** Session facts before the activity check, plus the parsed final complete entry timestamp. */
type WindowFacts = Omit<SessionFacts, "updated_at"> & { readonly finalTimestamp: string | null }

const mayHoldFact = (buf: Buffer, needUser: boolean): boolean =>
  buf.includes(N_INFO) || buf.includes(N_ARCH) || (needUser && buf.includes(N_USER)) || buf.includes(N_UNI)

function* finalCompleteLine(
  size: number,
  win: Buffer,
  read: number,
  len: number,
  winStart: number,
): Generator<WindowRequest, Buffer | null, WindowBytes> {
  if (size === 0 || read !== len || win[len - 1] !== 0x0a) return null
  const end = len - 1
  const nl = end > 0 ? win.lastIndexOf(0x0a, end - 1) : -1
  if (nl !== -1) return win.subarray(nl + 1, end)
  if (winStart === 0) return win.subarray(0, end)
  const chunks: Buffer[] = [Buffer.from(win.subarray(0, end))]
  let remaining = winStart
  let scanned = end
  while (remaining > 0 && scanned < SESSION_FACTS_LAST_LINE_MAX_BYTES) {
    const length = Math.min(SESSION_FACTS_WINDOW_BYTES, remaining, SESSION_FACTS_LAST_LINE_MAX_BYTES - scanned)
    const start = remaining - length
    const { buffer: chunk, bytesRead } = yield { position: start, length }
    if (bytesRead !== length) return null
    const found = chunk.lastIndexOf(0x0a)
    chunks.unshift(Buffer.from(found === -1 ? chunk : chunk.subarray(found + 1)))
    if (found !== -1 || start === 0) return Buffer.concat(chunks)
    scanned += length
    remaining = start
  }
  return null
}

type FactsScanState = EntryFacts & { header: JsonRecord | null; checked: boolean }

function scanWindowBuffer(buf: Buffer, dropFirst: boolean, dropLast: boolean, state: FactsScanState): void {
  let pos = 0
  if (dropFirst) {
    const nl = buf.indexOf(0x0a)
    if (nl === -1) return
    pos = nl + 1
  }
  let limit = buf.length
  if (dropLast) {
    const nl = buf.lastIndexOf(0x0a)
    if (nl === -1) return
    limit = nl
  }
  if (pos >= limit || (state.checked && !mayHoldFact(buf.subarray(pos, limit), state.first_user_text === null))) return

  while (pos < limit) {
    let nl = buf.indexOf(0x0a, pos)
    if (nl === -1 || nl > limit) nl = limit
    const line = buf.subarray(pos, nl)
    pos = nl + 1
    if (line.length === 0) continue
    if (state.checked && !mayHoldFact(line, state.first_user_text === null)) continue
    let entry: unknown
    try {
      entry = JSON.parse(line.toString("utf8"))
    } catch {
      continue
    }
    if (!isRecord(entry)) continue
    if (!state.checked) {
      state.checked = true
      if (
        entry.type !== "session" ||
        typeof entry.id !== "string" ||
        typeof entry.cwd !== "string" ||
        typeof entry.timestamp !== "string"
      )
        return
      state.header = entry
    } else {
      applyEntryFacts(entry, state)
    }
    if (pos < limit && !mayHoldFact(buf.subarray(pos, limit), state.first_user_text === null)) return
  }
}

/**
 * The bounded reads of one session file and the rules over them, as steps: each yield names the bytes it needs
 * and receives them, so the synchronous reader and the async one (a dead endpoint's listing) share every rule.
 */
function* sessionFactsSteps(size: number): Generator<WindowRequest, WindowFacts | null, WindowBytes> {
  const headLen = Math.min(size, SESSION_FACTS_WINDOW_BYTES)
  const { buffer: head, bytesRead: headRead } = yield { position: 0, length: headLen }
  const whole = size <= SESSION_FACTS_WINDOW_BYTES
  const state: FactsScanState = { header: null, checked: false, name: null, first_user_text: null, archived: false }
  scanWindowBuffer(head.subarray(0, headRead), false, !whole, state)
  const first = state.header
  if (first === null) return null
  let win = head
  let read = headRead
  let len = headLen
  let winStart = 0
  if (!whole) {
    const tailStart = Math.max(headLen, size - SESSION_FACTS_WINDOW_BYTES)
    len = size - tailStart + 1
    // One byte before the window says whether it starts on a whole line: only a line the window
    // cut (the byte before is not a newline) is dropped.
    const { buffer: tail, bytesRead: tailRead } = yield { position: tailStart - 1, length: len }
    if (tailRead > 1) scanWindowBuffer(tail.subarray(1, tailRead), tail[0] !== 0x0a, false, state)
    win = tail
    read = tailRead
    winStart = tailStart - 1
  }
  const finalTimestamp = finalEntryTimestamp(yield* finalCompleteLine(size, win, read, len, winStart))
  return {
    durable_id: first.id as string,
    cwd: first.cwd as string,
    created_at: first.timestamp as string,
    name: state.name,
    first_user_text: state.first_user_text,
    ...(state.archived ? { archived: true as const } : {}),
    finalTimestamp,
  }
}

type FileSnapshot = { readonly size: number; readonly mtimeMs: number }

/** `updated_at` only when the file did not change while it was read: an older timestamp is never reported as newest. */
function withActivity(
  { finalTimestamp, ...facts }: WindowFacts,
  before: FileSnapshot,
  after: FileSnapshot,
): SessionFacts {
  const unchanged = after.size === before.size && after.mtimeMs === before.mtimeMs
  return { ...facts, updated_at: unchanged ? finalTimestamp : null }
}

/**
 * Name, timestamps and first user message of one session JSONL, read from its first and last
 * SESSION_FACTS_WINDOW_BYTES plus a bounded scan for the final complete line. A rename recorded only
 * in the unread middle of a very long file is missed here; a live endpoint reports the current name
 * itself. `updated_at` is null when the final line is partial, malformed, or larger than
 * SESSION_FACTS_LAST_LINE_MAX_BYTES, because an older timestamp must never be reported as newest.
 * `null` when the file is unreadable or has no session header.
 */
export function readSessionFacts(path: string, read: SessionRead = readSync): SessionFacts | null {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch {
    return null
  }
  const ownScratch = !syncScratchInUse
  if (ownScratch) syncScratchInUse = true
  try {
    const before = fstatSync(fd)
    const steps = sessionFactsSteps(before.size)
    let step = steps.next()
    while (!step.done) {
      const buffer =
        ownScratch && step.value.length <= SYNC_SCRATCH.length
          ? SYNC_SCRATCH.subarray(0, step.value.length)
          : Buffer.allocUnsafe(step.value.length)
      step = steps.next({ buffer, bytesRead: read(fd, buffer, 0, buffer.length, step.value.position) })
    }
    return step.value === null ? null : withActivity(step.value, before, fstatSync(fd))
  } catch {
    return null
  } finally {
    if (ownScratch) syncScratchInUse = false
    closeSync(fd)
  }
}

/** `readSessionFacts` without blocking the event loop: the same bounded reads through a file handle. */
export async function readSessionFactsAsync(path: string): Promise<SessionFacts | null> {
  let handle: FileHandle
  try {
    handle = await open(path, "r")
  } catch {
    return null
  }
  try {
    const before = await handle.stat()
    const steps = sessionFactsSteps(before.size)
    let step = steps.next()
    while (!step.done) {
      const buffer = Buffer.allocUnsafe(step.value.length)
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, step.value.position)
      step = steps.next({ buffer, bytesRead })
    }
    return step.value === null ? null : withActivity(step.value, before, await handle.stat())
  } catch {
    return null
  } finally {
    await handle.close()
  }
}
