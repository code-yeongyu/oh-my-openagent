import { chmod, chown, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"

/** Only the owner reads and writes the Codex home's `config.toml`. */
const CODEX_CONFIG_MODE = 0o600
const RENAME_RETRY_DELAYS_MS = [10, 25, 50]

/** Replaces the config in one step. An existing file keeps its mode and owner, a new one is owner-only, a link stays. */
export async function writeConfig(configPath, content) {
  const target = await resolveLink(configPath)
  const existing = await ignoreMissing(stat(target))
  const mode = existing?.mode ?? CODEX_CONFIG_MODE
  const temporaryPath = join(dirname(target), `.tmp-${basename(target)}-${process.pid}-${Date.now()}`)
  try {
    await writeFile(temporaryPath, content, { mode: CODEX_CONFIG_MODE })
    await chmod(temporaryPath, mode & 0o777)
    if (process.getuid?.() === 0) {
      // Under sudo: the superuser's owner-only file would lock its user out.
      const { uid, gid } = existing ?? (await stat(dirname(target)))
      await chown(temporaryPath, uid, gid)
    }
    await renameWithRetry(temporaryPath, target)
  } catch (error) {
    await rm(temporaryPath, { force: true })
    // A file mounted by itself, as in a dev container, can be written but not replaced.
    if (error?.code !== "EBUSY") throw error
    await writeFile(target, content, { mode: CODEX_CONFIG_MODE })
  }
}

/** The file a config path stands for, also when it is a link whose target does not exist yet. */
async function resolveLink(path) {
  const real = await ignoreMissing(realpath(path))
  if (real !== undefined) return real
  const link = await ignoreMissing(readlink(path))
  return link === undefined ? path : resolve(dirname(path), link)
}

/**
 * Makes the config owner-only without touching its content. A file of another user or on a read-only disk keeps its
 * mode: only its owner can change it, and that must not stop Codex from starting.
 */
export async function ensureOwnerOnly(configPath) {
  const stats = await ignoreMissing(stat(configPath))
  if (stats === undefined || (stats.mode & 0o077) === 0) return
  try {
    await chmod(configPath, CODEX_CONFIG_MODE)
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
