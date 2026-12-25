import { chmod, chown, lstat, readFile, readlink, realpath, rename, stat, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"

const RENAME_RETRY_DELAYS_MS = [10, 25, 50] as const
const RETRIABLE_RENAME_CODES = new Set(["EPERM", "EBUSY"])
/** The mode of Codex's `config.toml` and its backups: only the owner reads and writes them. */
export const CODEX_CONFIG_MODE = 0o600

/**
 * Brings `config.toml` to `content`. Unchanged content is not rewritten. The file is owner-only afterwards, and a
 * rewrite's temporary file is created that way.
 */
export async function writeCodexConfig(configPath: string, content: string): Promise<void> {
  const target = await resolveSymlinkTarget(configPath)
  const mode = await stat(target).then((stats) => stats.mode, unless("ENOENT"))
  if (mode === undefined || (await readFile(target, "utf8")) !== content) {
    const ownedLike = mode === undefined ? dirname(target) : target
    await writeFileAtomic(target, content, CODEX_CONFIG_MODE, ownedLike)
  } else if ((mode & 0o077) !== 0) {
    // Only its owner can change the mode, and nobody can on a read-only disk; the content is right either way.
    await chmod(target, CODEX_CONFIG_MODE).catch(unless("EPERM", "EROFS"))
  }
}

/** Under sudo, gives `path` the owner of `like`, who could not open an owner-only file of the superuser. */
export async function keepOwnerAsRoot(path: string, like: string): Promise<void> {
  if (process.getuid?.() !== 0) return
  const { uid, gid } = await stat(like)
  await chown(path, uid, gid)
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
  await writeFile(temporaryPath, data, { mode })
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

async function renameWithRetry(fromPath: string, toPath: string): Promise<void> {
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
