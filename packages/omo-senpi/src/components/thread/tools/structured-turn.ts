import { closeSync, fstatSync, openSync, readSync } from "node:fs"

import type { ThreadStructuredTurn, ThreadToolResult } from "../contracts"
import { STRUCTURED_OUTPUT_ENTRY } from "../structured-output"
import { sendAddressBook } from "./internals"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "./ports"

/** The tail of a session file read for the newest turn's result: the entry sits right after that turn's final answer. */
const TAIL_BYTES = 64 * 1024

/**
 * The newest turn's structured result of a thread created with `json_schema` (`structured-output.ts`), from its session
 * file on this device. Walking back from the end, the first `omo-structured-output` entry is the newest turn's only when no
 * message comes after it: a message after it belongs to a turn that has not ended, which has no result yet.
 */
function newestStructuredTurn(sessionPath: string): ThreadStructuredTurn | undefined {
  let fd: number
  try {
    fd = openSync(sessionPath, "r")
  } catch {
    return undefined
  }
  try {
    const size = fstatSync(fd).size
    const length = Math.min(size, TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    readSync(fd, buffer, 0, length, size - length)
    const lines = buffer.toString("utf8").split("\n")
    if (length < size) lines.shift()
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const entry = parseLine(lines[index] ?? "")
      if (entry?.type === "message") return undefined
      if (entry?.type === "custom" && entry.customType === STRUCTURED_OUTPUT_ENTRY) return turnFrom(entry.data)
    }
    return undefined
  } finally {
    closeSync(fd)
  }
}

function parseLine(
  line: string,
): { readonly type?: unknown; readonly customType?: unknown; readonly data?: unknown } | undefined {
  if (line.trim() === "") return undefined
  try {
    const parsed: unknown = JSON.parse(line)
    return typeof parsed === "object" && parsed !== null ? parsed : undefined
  } catch {
    return undefined
  }
}

function turnFrom(data: unknown): ThreadStructuredTurn | undefined {
  if (typeof data !== "object" || data === null) return undefined
  const record = data as { readonly structured_output?: unknown; readonly structured_error?: unknown }
  if (typeof record.structured_error === "string") return { structured_error: record.structured_error }
  return "structured_output" in record ? { structured_output: record.structured_output } : undefined
}

export function withStructuredTurn(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  read: ThreadToolResult,
): ThreadToolResult {
  if (read.kind !== "ok" || !("items" in read) || read.device !== undefined) return read
  const entry = sendAddressBook(options, current, read.thread, true).find((found) => found.thread_id === read.thread)
  const path = entry?.session_path
  const turn = path === undefined || path === null ? undefined : newestStructuredTurn(path)
  return turn === undefined ? read : { ...read, turn }
}
