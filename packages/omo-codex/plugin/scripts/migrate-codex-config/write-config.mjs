import { chmod, lchown, lstat, readdir, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"

/** Only the owner reads and writes the Codex home's `config.toml`. */
const CODEX_CONFIG_MODE = 0o600
/** What follows the config's name in a clean-up's backup: `.backup-2026-12-01T10-11-12-345Z`. */
const BACKUP_SUFFIX = /^\.backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/
const RENAME_RETRY_DELAYS_MS = [10, 25, 50]

/** Replaces the config in one step. An existing file keeps its mode and owner, a new one is owner-only, a link stays. */
export async function writeConfig(configPath, content) {
  const target = await resolveLink(configPath)
  const existing = await ignoreMissing(stat(target))
  const mode = existing?.mode ?? CODEX_CONFIG_MODE
  const temporaryPath = join(dirname(target), `.tmp-${basename(target)}-${process.pid}-${Date.now()}`)
  try {
    await writeFile(temporaryPath, content, { mode: CODEX_CONFIG_MODE, flag: "wx" })
    await chmod(temporaryPath, mode & 0o777)
    if (process.getuid?.() === 0) {
      await giveToPerson(temporaryPath, existing, dirname(target))
    }
    await renameWithRetry(temporaryPath, target)
  } catch (error) {
    await rm(temporaryPath, { force: true })
    // A file mounted by itself, as in a dev container, can be written but not replaced.
    if (error?.code !== "EBUSY") throw error
    await writeFile(target, content, { mode: CODEX_CONFIG_MODE })
  }
}

/**
 * Under sudo, the superuser's owner-only file would lock its user out: `path` gets the owner of `existing`, or of the
 * folder when there is no such file or it is the superuser's own, left by an earlier run. Such
 * a leftover has one name, and the folder's owner could read it.
 */
async function giveToPerson(path, existing, folder) {
  const leftover =
    existing === undefined || (existing.uid === 0 && existing.nlink === 1 && (existing.mode & 0o004) !== 0)
  const { uid, gid } = leftover ? await stat(folder) : existing
  await lchown(path, uid, gid)
}

/** The file a config path stands for, also when it is a link whose target does not exist yet. */
async function resolveLink(path) {
  const real = await ignoreMissing(realpath(path))
  if (real !== undefined) return real
  const link = await ignoreMissing(readlink(path))
  return link === undefined ? path : resolve(dirname(path), link)
}

/** Makes the config and the backups of earlier clean-ups owner-only, without touching their content. */
export async function ensureOwnerOnly(configPath) {
  await closeToOthers(await resolveLink(configPath))
  const directory = dirname(configPath)
  for (const name of (await ignoreMissing(readdir(directory))) ?? []) {
    if (!name.startsWith(basename(configPath)) || !BACKUP_SUFFIX.test(name.slice(basename(configPath).length))) continue
    await closeToOthers(join(directory, name))
  }
}

// Changes the mode, and the owner of what the superuser left, but leaves a link alone. A file of another user or on a
// read-only disk keeps its mode: only its owner can change it, and that must not stop Codex from starting.
async function closeToOthers(path) {
  const stats = await ignoreMissing(lstat(path))
  if (stats === undefined || !stats.isFile() || (stats.uid === 0 && stats.nlink > 1)) return
  try {
    if (stats.uid === 0 && process.getuid?.() === 0) await giveToPerson(path, stats, dirname(path))
    if ((stats.mode & 0o077) !== 0) await chmod(path, CODEX_CONFIG_MODE)
  } catch (error) {
    if (error?.code !== "EPERM" && error?.code !== "EROFS") throw error
  }
}

// Windows refuses to replace a file another process has open for a moment.
async function renameWithRetry(from, to) {
  for (const delayMs of RENAME_RETRY_DELAYS_MS) {
    try {
      return await rename(from, to)
    } catch (error) {
      if (error?.code !== "EPERM" && error?.code !== "EBUSY") throw error
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
  await rename(from, to)
}

async function ignoreMissing(pending) {
  try {
    return await pending
  } catch (error) {
    if (error?.code === "ENOENT") return undefined
    throw error
  }
}
