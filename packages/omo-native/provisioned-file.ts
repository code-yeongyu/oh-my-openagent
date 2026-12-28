import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { isBusy } from "./runtime-prune"
import { pidAnswersSignalZero } from "./trust-retention"

export type RuntimeFileWrites = {
  readonly writeFileSync: (path: string, data: string | Uint8Array, options: { readonly mode: number }) => void
  readonly renameSync: (from: string, to: string) => void
}

export type FileDigest = { readonly sha256: string; readonly size: number }

type InstalledFile = FileDigest & {
  readonly destination: string
  /** On the volume of `destination`, and one of the folders a later start sweeps. */
  readonly temporaryDir: string
  readonly mode: number
}

export type KeptLeftover = { readonly path: string; readonly code: string }

const TEMPORARY_NAME = /\.tmp-(\d+)-[0-9a-f-]{36}$/
// Together 3.15 s.
const HELD_RETRY_DELAYS_MS = [50, 100, 200, 400, 800, 1600] as const

/** Workers and separate PID namespaces can share a PID, so the name is unique without it. */
export function temporaryPath(directory: string, destination: string): string {
  return join(directory, `${basename(destination)}.tmp-${process.pid}-${randomUUID()}`)
}

/** The code of an error the operating system gave; anything else is a defect and is thrown on. */
export function fileErrorCode(error: unknown): string {
  if (!(error instanceof Error && "code" in error)) throw error
  return String(error.code)
}

export function matchesDigest(bytes: Uint8Array, expected: FileDigest): boolean {
  return bytes.byteLength === expected.size && createHash("sha256").update(bytes).digest("hex") === expected.sha256
}

export function readFileIfExists(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

/** On Windows, antivirus software can hold a new file for a moment, and the rename is refused until it lets go. */
export function renameWhenReleased(from: string, to: string, platform = process.platform): void {
  for (const delay of [...HELD_RETRY_DELAYS_MS, undefined]) {
    try {
      renameSync(from, to)
      return
    } catch (error) {
      if (platform !== "win32" || !isBusy(error) || delay === undefined) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay)
    }
  }
}

export function holdsFile(path: string, expected: FileDigest): boolean {
  return existsSync(path) && matchesDigest(readFileSync(path), expected)
}

/** Puts `bytes` at the destination in one step, so no other start and no later one meets a part of them. */
export function installFile(file: InstalledFile, bytes: Uint8Array, writes: RuntimeFileWrites): void {
  const temporary = temporaryPath(file.temporaryDir, file.destination)
  try {
    for (const directory of [file.temporaryDir, dirname(file.destination)]) mkdirSync(directory, { recursive: true })
    writes.writeFileSync(temporary, bytes, { mode: file.mode })
    chmodSync(temporary, file.mode)
    writes.renameSync(temporary, file.destination)
  } catch (error) {
    // Windows refuses to replace a file that is in use; the same bytes from another process are as good.
    if (!holdsFile(file.destination, file)) throw error
  } finally {
    discardTemporary(temporary)
  }
}

export function discardTemporary(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch (error) {
    // Another program holds it for now. The sweep of a later start removes it, so it must not hide this start's result.
    fileErrorCode(error)
  }
}

/**
 * Removes the temporary files that killed starts left in `folders` of `root`, and answers with those it could not. Only
 * plain files directly in a folder count, and a folder that a link leads out of `root` is skipped.
 */
export function removeAbandonedTemporaries(root: string, folders: Iterable<string>): readonly KeptLeftover[] {
  const kept: KeptLeftover[] = []
  const attempt = (path: string, step: () => void) => {
    try {
      step()
    } catch (error) {
      const code = fileErrorCode(error)
      if (code !== "ENOENT") kept.push({ path, code })
    }
  }
  for (const folder of folders) {
    attempt(join(root, folder), () => {
      const directory = realpathSync(join(root, folder))
      if (directory !== join(realpathSync(root), folder)) return
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const pid = TEMPORARY_NAME.exec(entry.name)?.[1]
        if (pid === undefined || !entry.isFile()) continue
        const path = join(directory, entry.name)
        attempt(path, () => {
          if (!pidAnswersSignalZero(Number(pid))) rmSync(path, { force: true })
        })
      }
    })
  }
  return kept
}
