import { Database } from "bun:sqlite"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { writeDb } from "./fixture-core.ts"

function varint(value: number): Uint8Array {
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

/** A DB whose only step is in its WAL, without a -shm: what an agent leaves behind when it is killed. */
export function writeColdWalDb(root: string, id: string, item: Step): string {
  const path = join(root, "conversations", `${id}.db`)
  mkdirSync(dirname(path), { recursive: true })
  // Built elsewhere and copied: Windows keeps a -shm in place while any connection is open.
  const build = mkdtempSync(join(tmpdir(), "cas-cold-wal-"))
  const origin = writeAgyDb(build, id, [])
  const db = new Database(origin)
  try {
    db.run("PRAGMA journal_mode = WAL")
    db.run("INSERT INTO steps VALUES (?, ?, ?)", [item.index, item.type, item.payload])
    for (const suffix of ["", "-wal"]) copyFileSync(origin + suffix, path + suffix)
  } finally {
    db.close()
    rmSync(build, { recursive: true, force: true })
  }
  return path
}
