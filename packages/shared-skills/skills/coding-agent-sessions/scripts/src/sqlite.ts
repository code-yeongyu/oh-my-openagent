// Read-only access to the SQLite stores other agents own. A store is never written: it is opened read-only with
// query_only on. A store left with a WAL file and no -shm would get a -shm created next to it by any open, so such a
// store is copied into a temporary folder, read there, and the copy is removed.
import { Database, type SQLQueryBindings } from "bun:sqlite"
import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"

export type SqlValue = string | number | bigint | boolean | Uint8Array | null
export type SqlRow = { readonly [column: string]: SqlValue }

export type ReadDb = {
  all(sql: string, params?: readonly SQLQueryBindings[]): readonly SqlRow[]
}

function coldWal(path: string): boolean {
  const wal = `${path}-wal`
  return existsSync(wal) && statSync(wal).size > 0 && !existsSync(`${path}-shm`)
}

/** Runs `read` on the store at `path`; `undefined` when the file is not a readable database or a query fails. */
export function withReadDb<T>(path: string, read: (db: ReadDb) => T): T | undefined {
  let copyDir: string | undefined
  let db: Database | undefined
  try {
    let target = path
    if (coldWal(path)) {
      copyDir = mkdtempSync(join(tmpdir(), "cas-sqlite-"))
      target = join(copyDir, basename(path))
      copyFileSync(path, target)
      copyFileSync(`${path}-wal`, `${target}-wal`)
    }
    db = new Database(target, { readonly: true })
    db.run("PRAGMA query_only = 1")
    const open = db
    return read({ all: (sql, params = []) => open.query<SqlRow, SQLQueryBindings[]>(sql).all(...params) })
  } catch (error) {
    if (error instanceof Error) return undefined
    throw error
  } finally {
    db?.close()
    if (copyDir !== undefined) rmSync(copyDir, { recursive: true, force: true })
  }
}

export function cellText(row: SqlRow, column: string): string | null {
  const value = row[column]
  return typeof value === "string" ? value : null
}

export function cellNumber(row: SqlRow, column: string): number | null {
  const value = row[column]
  if (typeof value === "bigint") return Number(value)
  return typeof value === "number" ? value : null
}

export function cellInt(row: SqlRow, column: string): number | null {
  const value = cellNumber(row, column)
  return value !== null && Number.isInteger(value) ? value : null
}

export function cellBytes(row: SqlRow, column: string): Uint8Array | null {
  const value = row[column]
  return value instanceof Uint8Array ? value : null
}

/** Decodes a BLOB as strict UTF-8; `undefined` when it is not valid UTF-8 (Python's `bytes.decode()` raising). */
export function utf8OrUndefined(value: Uint8Array | null): string | undefined {
  if (value === null) return undefined
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(value)
  } catch (error) {
    if (error instanceof TypeError) return undefined
    throw error
  }
}
