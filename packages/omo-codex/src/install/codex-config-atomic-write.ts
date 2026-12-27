import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { asHomeOwner } from "./as-home-owner"

const RENAME_RETRY_DELAYS_MS = [10, 25, 50] as const
const RETRIABLE_RENAME_CODES = new Set(["EPERM", "EBUSY"])
/** Windows has neither flag. Without the second one, opening a pipe would wait for its other end. */
const OPEN_NO_LINK = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
/** The mode of Codex's `config.toml` and its backups: only the owner reads and writes them. */
const CODEX_CONFIG_MODE = 0o600
/** What follows the config's name in a clean-up's backup: `.backup-2026-12-01T10-11-12-345Z`. */
const BACKUP_SUFFIX = /^\.backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/

/** The config's text, or undefined when there is none. Creates the Codex home when `create` is set. */
export function readCodexConfig(configPath: string, options: { readonly create?: boolean } = {}): string | undefined {
  return asHomeOwner(dirname(configPath), () => {
    if (options.create === true) mkdirSync(dirname(configPath), { recursive: true })
    return ignoring(["ENOENT"], () => readFileSync(configPath, "utf8"))
  })
}

/**
 * Brings `config.toml` to `content`. Unchanged content is not rewritten. The file is owner-only afterwards, and a
 * rewrite's temporary file is created that way. Backups of earlier clean-ups become owner-only too. With `backup`, that
 * text is saved under this name first.
 */
export function writeCodexConfig(
  configPath: string,
  content: string,
  backup?: { readonly path: string; readonly content: string },
): void {
  asHomeOwner(dirname(configPath), () => {
    if (backup !== undefined) writeFileSync(backup.path, backup.content, { mode: CODEX_CONFIG_MODE })
    const target = resolveSymlinkTarget(configPath)
    if (ignoring(["ENOENT"], () => readFileSync(target, "utf8")) === content) ensureOwnerOnly(target)
    else writeFileAtomicSync(target, content, CODEX_CONFIG_MODE)
    const directory = dirname(configPath)
    for (const name of readdirSync(directory)) {
      if (!name.startsWith(basename(configPath)) || !BACKUP_SUFFIX.test(name.slice(basename(configPath).length)))
        continue
      ensureOwnerOnly(join(directory, name))
    }
  })
}

/** Brings a project's own `config.toml` to `content`. It and the `backup` of its earlier text keep the project's mode. */
export function writeProjectCodexConfig(
  configPath: string,
  content: string,
  backup: { readonly path: string; readonly content: string },
): void {
  asHomeOwner(dirname(configPath), () => {
    const mode = statSync(configPath).mode & 0o777
    writeFileAtomicSync(backup.path, backup.content, mode)
    writeFileAtomicSync(configPath, content, mode)
  })
}

/** Leaves a link alone, and a file whose mode this user or a read-only disk cannot change. */
function ensureOwnerOnly(path: string): void {
  if (!lstatSync(path).isFile()) return
  // Checked and changed through one open file: the name can stand for another file by the next call.
  const file = ignoring(["ELOOP", "EACCES", "ENOENT"], () => openSync(path, OPEN_NO_LINK))
  if (file === undefined) return
  try {
    const stats = fstatSync(file)
    if (!stats.isFile() || (stats.mode & 0o077) === 0) return
    ignoring(["EROFS"], () => {
      try {
        fchmodSync(file, CODEX_CONFIG_MODE)
      } catch (error) {
        // An earlier run as the superuser left it. Its folder's owner can put an own copy in its place.
        if (stats.uid !== 0 || process.geteuid?.() === 0 || !hasCode(error, ["EPERM"])) throw error
        writeFileAtomicSync(path, readFileSync(file, "utf8"), CODEX_CONFIG_MODE)
      }
    })
  } catch (error) {
    if (!hasCode(error, ["EPERM", "EACCES"])) throw error
  } finally {
    closeSync(file)
  }
}

function hasCode(error: unknown, codes: readonly string[]): boolean {
  return error instanceof Error && "code" in error && codes.includes(String(error.code))
}

function ignoring<T>(codes: readonly string[], work: () => T): T | undefined {
  try {
    return work()
  } catch (error) {
    if (hasCode(error, codes)) return undefined
    throw error
  }
}

export async function writeFileAtomic(targetPath: string, data: string, mode?: number): Promise<void> {
  writeFileAtomicSync(targetPath, data, mode)
}

function writeFileAtomicSync(targetPath: string, data: string, mode?: number): void {
  const writeTarget = resolveSymlinkTarget(targetPath)
  const temporaryPath = join(dirname(writeTarget), `.tmp-${basename(writeTarget)}-${process.pid}-${Date.now()}`)
  writeFileSync(temporaryPath, data, { mode, flag: "wx" })
  try {
    if (mode !== undefined) chmodSync(temporaryPath, mode)
    renameWithRetry(temporaryPath, writeTarget)
  } catch (error) {
    ignoring(["ENOENT", "EACCES", "EPERM", "EBUSY"], () => unlinkSync(temporaryPath))
    throw error
  }
}

function resolveSymlinkTarget(targetPath: string): string {
  const stats = ignoring(["ENOENT", "ENOTDIR"], () => lstatSync(targetPath))
  if (stats === undefined || !stats.isSymbolicLink()) return targetPath
  const real = ignoring(["ENOENT"], () => realpathSync(targetPath))
  if (real !== undefined) return real
  const linkValue = readlinkSync(targetPath)
  return isAbsolute(linkValue) ? linkValue : resolve(dirname(targetPath), linkValue)
}

// Windows refuses to replace a file another process has open for a moment. The wait is synchronous for asHomeOwner.
export function renameWithRetry(fromPath: string, toPath: string): void {
  for (const delayMs of RENAME_RETRY_DELAYS_MS) {
    try {
      return renameSync(fromPath, toPath)
    } catch (error) {
      if (!hasCode(error, [...RETRIABLE_RENAME_CODES])) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs)
    }
  }
  renameSync(fromPath, toPath)
}
