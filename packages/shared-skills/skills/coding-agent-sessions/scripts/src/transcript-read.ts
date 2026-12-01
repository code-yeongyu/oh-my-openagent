// A bounded slice of one JSONL transcript: the first or last `maxBytes` bytes, cut to whole lines, each event with
// its byte offset. A 500 MB transcript costs the same as a small one. Given the `path` of a row, nothing else is
// read; given a `session` id, the selected sources are scanned first to find its file.
import { existsSync } from "node:fs"
import { open } from "node:fs/promises"
import { type Json, parseJson } from "./json.ts"
import { resolveOne, type ScopeInput } from "./ops.ts"
import { fail, ok, type Ok, type OpError } from "./results.ts"
import { childCounts, type SessionRow, toRow } from "./rows.ts"
import type { Runtime } from "./runtime.ts"
import { isAgyDbPath, readAgyDb } from "./sources/agy-db.ts"

const DEFAULT_SLICE_BYTES = 32_768
const MAX_SLICE_BYTES = 1_048_576

export type ReadInput = ScopeInput & {
  readonly session?: string | undefined
  readonly path?: string | undefined
  readonly from?: "head" | "tail" | undefined
  readonly maxBytes?: number | undefined
}

export type SliceEvent = { readonly byte: number; readonly record: Json }

export type ReadResult =
  | Ok<{
      readonly session: SessionRow | null
      readonly path: string
      readonly from: "head" | "tail"
      readonly range: { readonly start_byte: number; readonly end_byte: number; readonly file_bytes: number }
      readonly events: readonly SliceEvent[]
      readonly truncated: boolean
    }>
  | OpError

type Window = {
  readonly start: number
  readonly bytes: Uint8Array
  readonly size: number
  readonly atLineStart?: boolean
}

async function readWindow(path: string, from: "head" | "tail", maxBytes: number): Promise<Window> {
  const handle = await open(path, "r")
  try {
    const size = (await handle.stat()).size
    const length = Math.min(maxBytes, size)
    const start = from === "head" ? 0 : size - length
    const bytes = new Uint8Array(length)
    const { bytesRead } = await handle.read(bytes, 0, length, start)
    return { start, bytes: bytes.subarray(0, bytesRead), size }
  } finally {
    await handle.close()
  }
}

/** Whole lines of the window: a tail drops its leading partial line, a head its trailing partial line. */
function sliceEvents(
  window: Window,
  from: "head" | "tail",
): { readonly events: SliceEvent[]; readonly end: number; readonly first: number } {
  const { bytes, start, size } = window
  const partialTail = from === "tail" && start > 0 && window.atLineStart !== true
  let cursor = partialTail ? bytes.indexOf(10) + 1 : 0
  if (partialTail && cursor === 0) return { events: [], end: start + bytes.length, first: start + bytes.length }
  const first = start + cursor
  const events: SliceEvent[] = []
  const decoder = new TextDecoder("utf-8", { fatal: false })
  while (cursor < bytes.length) {
    const newline = bytes.indexOf(10, cursor)
    const atEnd = start + bytes.length === size
    if (newline === -1 && !atEnd) break
    const stop = newline === -1 ? bytes.length : newline
    const record = parseJson(decoder.decode(bytes.subarray(cursor, stop)))
    if (record !== undefined) events.push({ byte: start + cursor, record })
    cursor = stop + 1
  }
  return { events, end: start + Math.min(cursor, bytes.length), first }
}

type Target = { readonly path: string; readonly session: SessionRow | null }

async function locate(input: ReadInput, runtime: Runtime): Promise<Target | OpError> {
  if ((input.path === undefined) === (input.session === undefined))
    return fail(
      "invalid_input",
      "pass exactly one of session and path",
      "Pass path: row.path from a list or search row (no scan), or session: an id.",
    )
  if (input.path !== undefined) {
    if (!existsSync(input.path))
      return fail(
        "session_not_found",
        `no file at ${input.path}`,
        "Take path from a current sessions.list or sessions.search row.",
      )
    if (!input.path.endsWith(".jsonl") && !isAgyDbPath(input.path)) return notJsonl(input.path)
    return { path: input.path, session: null }
  }
  const found = await resolveOne({ ...input, session: input.session ?? "" }, runtime)
  if ("kind" in found) return found
  if (!found.path.endsWith(".jsonl") && !isAgyDbPath(found.path)) return notJsonl(found.path)
  return { path: found.path, session: toRow(found, childCounts([found])) }
}

function notJsonl(path: string): OpError {
  return fail(
    "transcript_unavailable",
    `${path} is not a JSONL transcript`,
    "Use sessions.get for its prompts and events.",
  )
}

export async function transcriptRead(input: ReadInput, runtime: Runtime): Promise<ReadResult> {
  const maxBytes = input.maxBytes ?? DEFAULT_SLICE_BYTES
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_SLICE_BYTES)
    return fail(
      "invalid_input",
      `maxBytes must be 1..${MAX_SLICE_BYTES}`,
      `Omit maxBytes (${DEFAULT_SLICE_BYTES}) or pass a smaller slice.`,
    )
  const target = await locate(input, runtime)
  if ("kind" in target) return target
  const from = input.from ?? "tail"
  let window: Window
  if (isAgyDbPath(target.path)) {
    const rows = readAgyDb(target.path)
    if ("kind" in rows) return rows
    // Offsets refer to this normalized JSONL projection, not SQLite pages. No projected file is written.
    const bytes = new TextEncoder().encode(rows.map((row) => `${JSON.stringify(row)}\n`).join(""))
    const start = from === "head" ? 0 : Math.max(0, bytes.length - maxBytes)
    window = {
      start,
      bytes: bytes.subarray(start, start + maxBytes),
      size: bytes.length,
      atLineStart: start === 0 || bytes[start - 1] === 10,
    }
  } else {
    window = await readWindow(target.path, from, maxBytes)
  }
  const { events, end, first } = sliceEvents(window, from)
  return ok({
    session: target.session,
    path: target.path,
    from,
    range: { start_byte: first, end_byte: end, file_bytes: window.size },
    events,
    truncated: first > 0 || end < window.size,
  })
}
