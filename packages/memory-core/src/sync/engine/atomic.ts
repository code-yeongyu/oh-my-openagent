// Every durable write of the engine goes through here: write a temporary file in the target's
// own directory, fsync it, rename it over the target, fsync the directory. A crash at any
// instant leaves either the old file or the new one, never a half-written one.

import { randomBytes } from "node:crypto"
import { constants, type FileHandle, lstat, open } from "node:fs/promises"
import { mkdir, readFile, rename, rm, writeFile } from "../../fs/resilient"
import { basename, dirname, join } from "node:path"

import { syncJournalDirectory, syncJournalFile } from "../../journal/fsync"

export const TEMP_MARK = ".omo-sync-tmp-"

/**
 * Re-checks, at the point of use, that the directory a read or write goes to is still the place the caller resolved and
 * checked; throws `MovedDuringUse` when it is not. A read or write given one opens its file first (never through a
 * symlink as the last component), runs the check, then proves the open file is the one now at that path (same device
 * and inode), so a symlink swapped in after the caller's check cannot redirect it.
 */
export type ConfirmPlace = () => Promise<void>

export class MovedDuringUse extends Error {
  constructor() {
    super("The path no longer names the place it was resolved to.")
  }
}

// Windows has no O_NOFOLLOW; there the same-inode check below refuses a symlinked file instead.
const NOFOLLOW = constants.O_NOFOLLOW ?? 0

const code = (error: unknown): unknown => (error instanceof Error && "code" in error ? error.code : undefined)

async function confirmOpened(handle: FileHandle, path: string, confirm: ConfirmPlace): Promise<void> {
  await confirm()
  const [opened, there] = await Promise.all([handle.stat({ bigint: true }), lstat(path, { bigint: true })])
  if (opened.dev !== there.dev || opened.ino !== there.ino) throw new MovedDuringUse()
}

async function openChecked(path: string, flags: number): Promise<FileHandle> {
  try {
    return await open(path, flags | NOFOLLOW)
  } catch (error) {
    if (code(error) === "ELOOP") throw new MovedDuringUse()
    throw error
  }
}

// The confirmed write: the temporary file is created exclusively in the resolved directory, written and synced through
// its handle, confirmed in place, and only then renamed over the target. A directory swapped after the confirmation
// cannot take the record: the rename names the temporary file by its random name, which exists only where it was made.
async function writeConfirmed(path: string, data: string | Uint8Array, confirm: ConfirmPlace): Promise<void> {
  const dir = dirname(path)
  const temp = join(dir, `${TEMP_MARK}${basename(path)}.${randomBytes(6).toString("hex")}`)
  const handle = await openChecked(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL)
  try {
    try {
      await handle.writeFile(data)
      await handle.sync()
      await confirmOpened(handle, temp, confirm)
    } finally {
      await handle.close()
    }
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
  await syncJournalDirectory(dir)
}

export async function writeAtomic(path: string, data: string | Uint8Array, confirm?: ConfirmPlace): Promise<void> {
  if (confirm !== undefined) return writeConfirmed(path, data, confirm)
  const dir = dirname(path)
  await mkdir(dir, { recursive: true })
  const temp = join(dir, `${TEMP_MARK}${basename(path)}.${randomBytes(6).toString("hex")}`)
  try {
    await writeFile(temp, data)
    await syncJournalFile(temp)
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true })
    throw error
  }
  await syncJournalDirectory(dir)
}

export async function removeAtomic(path: string): Promise<void> {
  await rm(path, { force: true })
  await syncJournalDirectory(dirname(path))
}

async function readConfirmed<T>(path: string, fallback: T, confirm: ConfirmPlace): Promise<T> {
  let handle: FileHandle
  try {
    handle = await openChecked(path, constants.O_RDONLY)
  } catch (error) {
    if (code(error) !== "ENOENT") throw error
    await confirm()
    return fallback
  }
  try {
    await confirmOpened(handle, path, confirm)
    return JSON.parse(await handle.readFile("utf8")) as T
  } finally {
    await handle.close()
  }
}

export async function readJson<T>(path: string, fallback: T, confirm?: ConfirmPlace): Promise<T> {
  if (confirm !== undefined) return readConfirmed(path, fallback, confirm)
  let text: string
  try {
    text = await readFile(path, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return fallback
    throw error
  }
  return JSON.parse(text) as T
}

export function writeJson(path: string, value: unknown, confirm?: ConfirmPlace): Promise<void> {
  return writeAtomic(path, `${JSON.stringify(value)}\n`, confirm)
}
