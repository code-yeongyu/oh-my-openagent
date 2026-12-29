import { StringDecoder } from "node:string_decoder"

import type { RpcObject } from "./socket-auth"

const isRecord = (value: unknown): value is RpcObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** One framed line as a record: a JSON object, or undefined for anything else (a host's stray output, a bad line). */
export function parseJsonObjectLine(line: string): RpcObject | undefined {
  try {
    const value: unknown = JSON.parse(line)
    return isRecord(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Strict LF framing of a JSONL byte stream (senpi docs/rpc.md "Framing"): only `\n` ends a record, and a multi-byte
 * character split across chunks is decoded whole. `write` takes the next chunk and returns the records it completed as
 * sent, blank ones and a trailing `\r` included; an unterminated tail waits for the next chunk. Only the new text is
 * searched for `\n`, so a record costs time in proportion to its size however many chunks carry it (#17911).
 */
export function createJsonlRecords(): {
  readonly write: (chunk: string | Uint8Array) => string[]
  /** Characters of the unterminated tail received so far. */
  readonly tailLength: () => number
} {
  const decoder = new StringDecoder("utf8")
  let tail = ""
  return {
    write: (chunk) => {
      const text =
        typeof chunk === "string" ? chunk : decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
      const records: string[] = []
      let start = 0
      for (let newline = text.indexOf("\n"); newline >= 0; newline = text.indexOf("\n", start)) {
        records.push(tail + text.slice(start, newline))
        tail = ""
        start = newline + 1
      }
      tail += text.slice(start)
      return records
    },
    tailLength: () => tail.length,
  }
}

/** The records of {@link createJsonlRecords} a reader parses: a trailing `\r` is dropped and blank lines are skipped. */
export function createJsonlLines(): (chunk: string | Uint8Array) => string[] {
  const records = createJsonlRecords()
  return (chunk) =>
    records
      .write(chunk)
      .map((record) => (record.endsWith("\r") ? record.slice(0, -1) : record))
      .filter((line) => line.trim() !== "")
}
