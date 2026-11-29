// Builders for the synthetic session store the parity tests run on. Nothing here is a real session.
import { Database } from "bun:sqlite"
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type JsonMap = { [key: string]: Json }
export type SqlParam = string | number | null | Uint8Array
export type SqlStatement = string | { sql: string; params: readonly SqlParam[] }

/** Every fixture file gets this mtime, so timestamps derived from a file's mtime are stable. */
export const FIXTURE_MTIME_SECONDS = 1_780_000_000

export function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

export function writeJson(path: string, value: Json): void {
  writeText(path, JSON.stringify(value))
}

export function writeJsonl(path: string, rows: readonly JsonMap[]): void {
  writeText(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`)
}

export function writeDb(path: string, statements: readonly SqlStatement[]): void {
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { create: true })
  try {
    for (const statement of statements) {
      if (typeof statement === "string") db.run(statement)
      else db.run(statement.sql, [...statement.params])
    }
  } finally {
    db.close()
  }
}

export function utf8(value: Json): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value))
}

export function userText(text: string): Json {
  return [{ type: "text", text }]
}

export function pinMtimes(root: string, seconds: number = FIXTURE_MTIME_SECONDS): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) pinMtimes(path, seconds)
    else utimesSync(path, seconds, seconds)
  }
}
