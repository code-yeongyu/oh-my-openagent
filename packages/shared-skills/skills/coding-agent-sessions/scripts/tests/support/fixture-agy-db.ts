import { join } from "node:path"
import { writeDb } from "./fixture-core.ts"

export function varint(value: number): Uint8Array {
  const bytes: number[] = []
  let remaining = BigInt(value)
  do {
    const low = Number(remaining & 127n)
    remaining >>= 7n
    bytes.push(low | (remaining > 0n ? 128 : 0))
  } while (remaining > 0n)
  return new Uint8Array(bytes)
}

export function message(...fields: readonly Uint8Array[]): Uint8Array {
  return new Uint8Array(fields.flatMap((field) => [...field]))
}

export function field(number: number, value: string | number | Uint8Array): Uint8Array {
  if (typeof value === "number") return message(varint(number * 8), varint(value))
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value
  return message(varint(number * 8 + 2), varint(bytes.length), bytes)
}

export type Step = { readonly index: number; readonly type: number; readonly payload: Uint8Array }

export function step(index: number, type: number, body: Uint8Array): Step {
  const bodyField =
    new Map([
      [14, 19],
      [15, 20],
      [132, 140],
      [101, 114],
      [23, 30],
    ]).get(type) ?? 200
  return {
    index,
    type,
    payload: message(
      field(1, type),
      field(4, 3),
      field(5, field(1, message(field(1, 1_793_563_200 + index), field(2, 123_000_000)))),
      field(bodyField, body),
    ),
  }
}

export function writeAgyDb(root: string, id: string, steps: readonly Step[]): string {
  const path = join(root, "conversations", `${id}.db`)
  writeDb(path, [
    "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
    ...steps.map((item) => ({
      sql: "INSERT INTO steps VALUES (?, ?, ?)",
      params: [item.index, item.type, item.payload],
    })),
  ])
  return path
}
