import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

/**
 * Local Capy Drive: a shared handoff store with per-path commits.
 * Blobs are content-addressed (sha256); each path keeps its own
 * version history row. Agent writes use compare-and-swap on the
 * path version and carry an idempotency `writeId` so replay after
 * a crash/sleep lands exactly once. Writers to different paths
 * never conflict or rebase.
 */
export type DriveRow = {
  readonly path: string
  readonly version: number
  readonly blobHash: string
  readonly updatedBy: string
  readonly updatedAt: string
  readonly lastWriteId: string
  readonly history: readonly DriveVersion[]
}

export type DriveVersion = {
  readonly version: number
  readonly blobHash: string
  readonly updatedBy: string
  readonly updatedAt: string
  readonly writeId: string
}

export type DriveWriteInput = {
  readonly path: string
  readonly content: string
  readonly author: string
  readonly writeId: string
  readonly expectedVersion?: number
}

export class DriveCasConflictError extends Error {
  readonly path: string
  readonly expected: number
  readonly actual: number
  constructor(path: string, expected: number, actual: number) {
    super(`drive CAS conflict on ${path}: expected version ${expected}, current version ${actual}`)
    this.name = "DriveCasConflictError"
    this.path = path
    this.expected = expected
    this.actual = actual
  }
}

export class DriveNotFoundError extends Error {
  constructor(path: string) {
    super(`drive path not found: ${path}`)
    this.name = "DriveNotFoundError"
  }
}

function blobHash(content: string): string {
  return createHash("sha256").update(content).digest("hex")
}

function encodePath(path: string): string {
  return Buffer.from(path, "utf8").toString("hex")
}

export class SwarmDrive {
  readonly root: string

  constructor(root: string) {
    this.root = root
    mkdirSync(join(root, "blobs"), { recursive: true })
    mkdirSync(join(root, "rows"), { recursive: true })
  }

  private rowPath(path: string): string {
    return join(this.root, "rows", `${encodePath(path)}.json`)
  }

  private blobPath(hash: string): string {
    return join(this.root, "blobs", hash)
  }

  private withLock<T>(fn: () => T): T {
    const lockDir = join(this.root, ".lock")
    const deadline = Date.now() + 10000
    for (;;) {
      try {
        mkdirSync(lockDir)
        break
      } catch {
        if (Date.now() > deadline) throw new Error("drive lock timeout")
        const until = Date.now() + 5
        while (Date.now() < until) {
          /* short spin; lock held only for one path-row commit */
        }
      }
    }
    try {
      return fn()
    } finally {
      rmSync(lockDir, { recursive: true, force: true })
    }
  }

  readRow(path: string): DriveRow | null {
    const rowFile = this.rowPath(path)
    if (!existsSync(rowFile)) return null
    return JSON.parse(readFileSync(rowFile, "utf8")) as DriveRow
  }

  read(path: string): { readonly content: string; readonly version: number; readonly blobHash: string } {
    const row = this.readRow(path)
    if (!row) throw new DriveNotFoundError(path)
    return { content: readFileSync(this.blobPath(row.blobHash), "utf8"), version: row.version, blobHash: row.blobHash }
  }

  write(input: DriveWriteInput): { readonly version: number; readonly blobHash: string; readonly replayed: boolean } {
    return this.withLock(() => {
      const existing = this.readRow(input.path)
      if (existing && existing.lastWriteId === input.writeId) {
        return { version: existing.version, blobHash: existing.blobHash, replayed: true }
      }
      const actual = existing ? existing.version : 0
      if (input.expectedVersion !== undefined && input.expectedVersion !== actual) {
        throw new DriveCasConflictError(input.path, input.expectedVersion, actual)
      }
      const hash = blobHash(input.content)
      const blobFile = this.blobPath(hash)
      if (!existsSync(blobFile)) {
        mkdirSync(dirname(blobFile), { recursive: true })
        writeFileSync(blobFile, input.content, "utf8")
      }
      const version = actual + 1
      const at = new Date().toISOString()
      const entry: DriveVersion = { version, blobHash: hash, updatedBy: input.author, updatedAt: at, writeId: input.writeId }
      const row: DriveRow = {
        path: input.path,
        version,
        blobHash: hash,
        updatedBy: input.author,
        updatedAt: at,
        lastWriteId: input.writeId,
        history: [...(existing?.history ?? []), entry],
      }
      const rowFile = this.rowPath(input.path)
      const tmp = `${rowFile}.tmp-${process.pid}`
      writeFileSync(tmp, JSON.stringify(row, null, 2), "utf8")
      renameSync(tmp, rowFile)
      return { version, blobHash: hash, replayed: false }
    })
  }

  history(path: string): readonly DriveVersion[] {
    const row = this.readRow(path)
    if (!row) throw new DriveNotFoundError(path)
    return row.history
  }
}
