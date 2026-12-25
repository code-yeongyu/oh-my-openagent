import type { Stats } from "node:fs"
import {
  chmod,
  lchown,
  lstat,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"

const RENAME_RETRY_DELAYS_MS = [10, 25, 50] as const
const RETRIABLE_RENAME_CODES = new Set(["EPERM", "EBUSY"])
/** The mode of Codex's `config.toml` and its backups: only the owner reads and writes them. */
export const CODEX_CONFIG_MODE = 0o600
/** What follows the config's name in a clean-up's backup: `.backup-2026-12-01T10-11-12-345Z`. */
const BACKUP_SUFFIX = /^\.backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/

/**
 * Brings `config.toml` to `content`. Unchanged content is not rewritten. The file is owner-only afterwards, and a
 * rewrite's temporary file is created that way. Backups of earlier clean-ups become owner-only too.
 */
export async function writeCodexConfig(configPath: string, content: string): Promise<void> {
  const target = await resolveSymlinkTarget(configPath)
  const mode = await stat(target).then((stats) => stats.mode, unless("ENOENT"))
  if (mode === undefined || (await readFile(target, "utf8")) !== content) {
    const ownedLike = mode === undefined ? dirname(target) : target
    await writeFileAtomic(target, content, CODEX_CONFIG_MODE, ownedLike)
  } else {
    await ensureOwnerOnly(target)
  }
  const directory = dirname(configPath)
  for (const name of await readdir(directory)) {
    if (!name.startsWith(basename(configPath)) || !BACKUP_SUFFIX.test(name.slice(basename(configPath).length))) continue
    await ensureOwnerOnly(join(directory, name))
  }
}

/**
 * Changes the mode, and the owner of what the superuser left. Leaves a link alone, and a file whose mode this user or a
 * read-only disk cannot change.
 */
async function ensureOwnerOnly(path: string): Promise<void> {
  const stats = await lstat(path)
  if (!stats.isFile() || (stats.uid === 0 && stats.nlink > 1)) return
  try {
    if (stats.uid === 0) await keepOwnerAsRoot(path, path)
    if ((stats.mode & 0o077) !== 0) await chmod(path, CODEX_CONFIG_MODE)
  } catch (error) {
    unless("EPERM", "EROFS")(error)
  }
}

/**
 * Under sudo, gives `path` the owner of `like`, who could not open an owner-only file of the superuser. When `like` is the
 * superuser's own, left by an earlier run, the owner of its folder counts.
 */
export async function keepOwnerAsRoot(path: string, like: string): Promise<void> {
  if (process.getuid?.() !== 0) return
  const existing = await stat(like)
  const { uid, gid } = isLeftover(existing) ? await stat(dirname(like)) : existing
  await lchown(path, uid, gid)
}

/** What an earlier run as the superuser left: its own file of one name, which the folder's owner could read. */
function isLeftover(stats: Stats): boolean {
  return stats.uid === 0 && stats.nlink === 1 && (stats.mode & 0o004) !== 0
}

function unless(...codes: readonly string[]): (error: unknown) => undefined {
  return (error) => {
    if (error instanceof Error && "code" in error && codes.includes(String(error.code))) return undefined
    throw error
  }
}

export async function writeFileAtomic(
  targetPath: string,
  data: string,
  mode?: number,
  ownedLike?: string,
): Promise<void> {
  const writeTarget = await resolveSymlinkTarget(targetPath)
  const temporaryPath = join(dirname(writeTarget), `.tmp-${basename(writeTarget)}-${process.pid}-${Date.now()}`)
  await writeFile(temporaryPath, data, { mode, flag: "wx" })
  try {
    if (mode !== undefined) await chmod(temporaryPath, mode)
    if (ownedLike !== undefined) await keepOwnerAsRoot(temporaryPath, ownedLike)
    await renameWithRetry(temporaryPath, writeTarget)
  } catch (error) {
    await unlink(temporaryPath).catch((unlinkError: unknown) => {
      if (unlinkError instanceof Error) return
      return
    })
    throw error
  }
}

async function resolveSymlinkTarget(targetPath: string): Promise<string> {
  try {
    const linkStats = await lstat(targetPath)
    if (!linkStats.isSymbolicLink()) return targetPath
  } catch (error) {
    if (error instanceof Error) return targetPath
    return targetPath
  }

  try {
    return await realpath(targetPath)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    const linkValue = await readlink(targetPath)
    return isAbsolute(linkValue) ? linkValue : resolve(dirname(targetPath), linkValue)
  }
}

export async function renameWithRetry(fromPath: string, toPath: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(fromPath, toPath)
      return
    } catch (error) {
      if (!isRetriableRenameError(error) || attempt >= RENAME_RETRY_DELAYS_MS.length) {
        throw error
      }
      await delay(RENAME_RETRY_DELAYS_MS[attempt] ?? 0)
    }
  }
}

function isRetriableRenameError(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false
  return typeof error.code === "string" && RETRIABLE_RENAME_CODES.has(error.code)
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds))
}
