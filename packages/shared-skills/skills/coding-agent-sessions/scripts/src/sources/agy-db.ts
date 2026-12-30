// Observed Antigravity CLI step fields, not an official protobuf schema. Decode only known text-bearing fields;
// never recursively guess that arbitrary printable bytes are conversation text. See references/agy.md.
import { basename, dirname } from "node:path"
import { type JsonMap, parseJson } from "../json.ts"
import { Proto, ProtobufError } from "../protobuf.ts"
import { fail, type OpError } from "../results.ts"
import { cellBytes, cellInt, type ReadDb, type SqlRow, withReadDb } from "../sqlite.ts"

const STEPS_SQL = "select idx, step_type, step_payload from steps order by idx"

export function isAgyDbPath(path: string): boolean {
  return basename(dirname(path)) === "conversations" && path.endsWith(".db")
}

function body(message: Proto, field: number): Proto {
  const value = message.message(field)
  if (value === undefined) throw new ProtobufError("missing step body")
  return value
}

function timestamp(message: Proto): string | undefined {
  const stamp = message.message(5)?.message(1)
  const seconds = stamp?.int(1)
  if (seconds === undefined) return undefined
  const nanos = stamp?.int(2) ?? 0
  if (nanos > 999_999_999) throw new ProtobufError("invalid timestamp")
  return new Date(seconds * 1000 + Math.floor(nanos / 1_000_000)).toISOString()
}

function joinTextParts(parts: readonly string[]): string {
  if (!parts.some((part) => part.length > 0)) throw new ProtobufError("empty text parts")
  return parts.join("\n")
}

function stepText(message: Proto, type: number): JsonMap {
  switch (type) {
    case 14: {
      const user = body(message, 19)
      const direct = user.text(2)
      const parts = user.messages(3).map((part) => {
        const text = part.text(1)
        if (text === undefined) throw new ProtobufError("unrecognized user text part")
        return text
      })
      if (direct !== undefined && parts.length > 0 && direct !== joinTextParts(parts))
        throw new ProtobufError("conflicting user text")
      return { type: "USER_INPUT", content: joinTextParts(direct === undefined ? parts : [direct]) }
    }
    case 15: {
      const planner = body(message, 20)
      const content = planner.text(1)
      const thinking = planner.text(3)
      const calls = planner.messages(7).map((call) => {
        const name = call.text(2)
        const args = parseJson(call.text(3) ?? "")
        if (!name || args === undefined) throw new ProtobufError("unrecognized tool call")
        return { name, args }
      })
      if (content === undefined && thinking === undefined && calls.length === 0)
        throw new ProtobufError("unrecognized planner response")
      return {
        type: "PLANNER_RESPONSE",
        ...(content === undefined ? {} : { content }),
        ...(thinking === undefined ? {} : { thinking }),
        ...(calls.length === 0 ? {} : { tool_calls: calls }),
      }
    }
    case 132: {
      const generic = body(message, 140)
      const parts = generic.messages(1).map((part) => {
        const text = part.text(2)
        if (text === undefined) throw new ProtobufError("unrecognized output text part")
        return text
      })
      return { type: "GENERIC", content: joinTextParts(parts) }
    }
    case 101: {
      const content = body(message, 114).text(1)
      if (content === undefined) throw new ProtobufError("unrecognized system message")
      return { type: "SYSTEM_MESSAGE", content }
    }
    case 23: {
      const checkpoint = body(message, 30)
      const note = checkpoint.text(5)
      const parts = checkpoint.messages(30).map((part) => {
        const text = part.text(1)
        if (text === undefined) throw new ProtobufError("unrecognized checkpoint text part")
        return text
      })
      return { type: "CHECKPOINT", content: joinTextParts([...(note === undefined ? [] : [note]), ...parts]) }
    }
    default:
      throw new ProtobufError("unknown step type")
  }
}

function decodeStep(row: SqlRow): JsonMap {
  const index = cellInt(row, "idx")
  const type = cellInt(row, "step_type")
  const payload = cellBytes(row, "step_payload")
  if (index === null || index < 0 || type === null || payload === null) throw new ProtobufError("invalid steps row")
  const message = new Proto(payload)
  if (message.int(1) !== type) throw new ProtobufError("step type mismatch")
  const created = timestamp(message)
  return { step_index: index, ...(created === undefined ? {} : { created_at: created }), ...stepText(message, type) }
}

/** Unsupported or malformed stores return a refusal, never an empty success or a guessed transcript. */
function readSteps<T>(path: string, read: (db: ReadDb) => T): T | OpError {
  return (
    withReadDb(path, read) ??
    fail(
      "transcript_unavailable",
      "unsupported or malformed agy conversation database",
      "Use the brain JSONL transcript when available; this DB layout is not recognized.",
    )
  )
}

export function readAgyDb(path: string): readonly JsonMap[] | OpError {
  return readSteps(path, (db) => db.all(STEPS_SQL).map(decodeStep))
}

type StepSlice = {
  readonly range: { readonly start_byte: number; readonly end_byte: number; readonly file_bytes: number | null }
  readonly events: readonly { readonly byte: number; readonly record: JsonMap }[]
  readonly truncated: boolean
}

/**
 * The first or last whole steps whose JSON lines fit in `maxBytes`. Decoding stops at the first step that does not
 * fit, so the projection's size is known only when every step fits: a cut tail counts its offsets back from the end.
 */
export function sliceAgyDb(path: string, from: "head" | "tail", maxBytes: number): StepSlice | OpError {
  return readSteps(path, (db) => {
    const steps: { readonly byte: number; readonly record: JsonMap }[] = []
    let used = 0
    let truncated = false
    for (const row of db.each(from === "head" ? STEPS_SQL : `${STEPS_SQL} desc`)) {
      const record = decodeStep(row)
      const length = Buffer.byteLength(JSON.stringify(record)) + 1
      if (used + length > maxBytes) {
        truncated = true
        break
      }
      steps.push({ byte: from === "head" ? used : -(used + length), record })
      used += length
    }
    const size = truncated ? null : used
    if (from === "head") return { range: { start_byte: 0, end_byte: used, file_bytes: size }, events: steps, truncated }
    const end = size ?? 0
    return {
      range: { start_byte: end - used, end_byte: end, file_bytes: size },
      events: steps.reverse().map(({ byte, record }) => ({ byte: end + byte, record })),
      truncated,
    }
  })
}
