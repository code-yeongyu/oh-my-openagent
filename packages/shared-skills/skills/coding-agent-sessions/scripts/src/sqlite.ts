// Read-only access to the SQLite stores other agents own. A store is never written: it is opened read-only with
// query_only on. A store left with a WAL file and no -shm would get a -shm created next to it by any open, so such a
// store is copied into a temporary folder, read there, and the copy is removed.
import { constants, Database, type SQLQueryBindings } from "bun:sqlite"
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { pathToFileURL } from "node:url"

export type SqlValue = string | number | bigint | boolean | Uint8Array | null
export type SqlRow = { readonly [column: string]: SqlValue }

export type ReadDb = {
  all(sql: string, params?: readonly SQLQueryBindings[]): readonly SqlRow[]
  /** Rows loaded one at a time: leaving the loop early leaves the rest of the store unread. */
  each(sql: string): Iterable<SqlRow>
}

// Finalized on exit: an open statement would keep a private copy's file in use while its folder is removed.
function* eachRow(db: Database, sql: string): Generator<SqlRow> {
  using statement = db.prepare<SqlRow, []>(sql)
  yield* statement.iterate()
}

function coldWal(path: string): boolean {
  if (existsSync(`${path}-shm`)) return false
  const fd = openSync(path, "r")
  try {
    const header = new Uint8Array(20)
    readSync(fd, header, 0, header.length, 0)
    return header[18] === 2 && header[19] === 2
  } finally {
    closeSync(fd)
  }
}

function snapshotState(path: string): string {
  return [path, `${path}-wal`]
    .map((file) => {
      if (!existsSync(file)) return "missing"
      const stat = statSync(file, { bigint: true })
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
    })
    .join("|")
}

/** Runs `read` on the store at `path`; `undefined` when the file is not a readable database or a query fails. */
export function withReadDb<T>(path: string, read: (db: ReadDb) => T): T | undefined {
  let copyDir: string | undefined
  let db: Database | undefined
  try {
    const source = realpathSync(path)
    let target = source
    let immutable = false
    let snapshot: string | undefined
    if (coldWal(source)) {
      snapshot = snapshotState(source)
      copyDir = mkdtempSync(join(tmpdir(), "cas-sqlite-"))
      target = join(copyDir, basename(source))
      copyFileSync(source, target)
      const wal = `${source}-wal`
      if (existsSync(wal) && statSync(wal).size > 0) copyFileSync(wal, `${target}-wal`)
      else immutable = true
      if (snapshot !== snapshotState(source)) return undefined
    }
    // A checkpointed WAL-mode copy has no sidecars to replay. Immutable applies only to this private copy:
    // refuse the result if the source DB/WAL changes during the copy or read.
    db = immutable
      ? new Database(
          `${pathToFileURL(target).href}?immutable=1`,
          constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI,
        )
      : new Database(target, { readonly: true })
    db.run("PRAGMA query_only = 1")
    const open = db
    const result = read({
      all: (sql, params = []) => open.query<SqlRow, SQLQueryBindings[]>(sql).all(...params),
      each: (sql) => eachRow(open, sql),
    })
    return snapshot !== undefined && snapshot !== snapshotState(source) ? undefined : result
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
