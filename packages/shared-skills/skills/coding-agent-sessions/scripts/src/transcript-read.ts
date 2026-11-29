// A bounded slice of one JSONL transcript: the first or last `maxBytes` bytes, cut to whole lines, each event with
// its byte offset. A 500 MB transcript costs the same as a small one.
import { open } from "node:fs/promises"
import { type Json, parseJson } from "./json.ts"
import { resolveOne, type ScopeInput } from "./ops.ts"
import { fail, ok, type Ok, type OpError } from "./results.ts"
import { childCounts, type SessionRow, toRow } from "./rows.ts"
import type { Runtime } from "./runtime.ts"

export const DEFAULT_SLICE_BYTES = 32_768
const MAX_SLICE_BYTES = 1_048_576

export type ReadInput = ScopeInput & {
  readonly session: string
  readonly from?: "head" | "tail" | undefined
  readonly maxBytes?: number | undefined
}

export type SliceEvent = { readonly byte: number; readonly record: Json }

export type ReadResult =
  | Ok<{
      readonly session: SessionRow
      readonly path: string
      readonly from: "head" | "tail"
      readonly range: { readonly start_byte: number; readonly end_byte: number; readonly file_bytes: number }
      readonly events: readonly SliceEvent[]
      readonly truncated: boolean
    }>
  | OpError

type Window = { readonly start: number; readonly bytes: Uint8Array; readonly size: number }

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
  let cursor = from === "tail" && start > 0 ? bytes.indexOf(10) + 1 : 0
  if (from === "tail" && start > 0 && cursor === 0)
    return { events: [], end: start + bytes.length, first: start + bytes.length }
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

export async function transcriptRead(input: ReadInput, runtime: Runtime): Promise<ReadResult> {
  const maxBytes = input.maxBytes ?? DEFAULT_SLICE_BYTES
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_SLICE_BYTES)
    return fail(
      "invalid_input",
      `maxBytes must be 1..${MAX_SLICE_BYTES}`,
      `Omit maxBytes (${DEFAULT_SLICE_BYTES}) or pass a smaller slice.`,
    )
  const found = await resolveOne(input, runtime)
  if ("kind" in found) return found
  if (!found.path.endsWith(".jsonl"))
    return fail(
      "transcript_unavailable",
      `${found.platform} keeps ${found.id} in ${found.path}, not a JSONL transcript`,
      "Use sessions.get for its prompts and events.",
    )
  const from = input.from ?? "tail"
  const window = await readWindow(found.path, from, maxBytes)
  const { events, end, first } = sliceEvents(window, from)
  return ok({
    session: toRow(found, childCounts([found])),
    path: found.path,
    from,
    range: { start_byte: first, end_byte: end, file_bytes: window.size },
    events,
    truncated: first > 0 || end < window.size,
  })
}
