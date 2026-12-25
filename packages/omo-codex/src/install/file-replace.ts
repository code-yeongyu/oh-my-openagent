import { chmod, copyFile, rm, symlink, writeFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { renameWithRetry } from "./codex-config-atomic-write"

let nextTemporary = 0

// Replaces an existing entry in two steps: the new bytes or link are staged under a temporary name in the same
// directory, then renamed over the old entry. A failure while staging (ENOSPC, EACCES) leaves the old entry intact
// instead of deleting it first, and a reader never sees the path missing.
async function replaceEntry(targetPath: string, stage: (temporaryPath: string) => Promise<void>): Promise<void> {
  nextTemporary += 1
  const temporaryPath = join(
    dirname(targetPath),
    `.${basename(targetPath)}.omo-${process.pid}-${Date.now()}-${nextTemporary}`,
  )
  try {
    await stage(temporaryPath)
    await renameWithRetry(temporaryPath, targetPath)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
}

export function replaceFileWithCopy(targetPath: string, sourcePath: string): Promise<void> {
  return replaceEntry(targetPath, (temporaryPath) => copyFile(sourcePath, temporaryPath))
}

export function replaceFileWithContent(targetPath: string, content: string, mode?: number): Promise<void> {
  return replaceEntry(targetPath, async (temporaryPath) => {
    await writeFile(temporaryPath, content)
    if (mode !== undefined) await chmod(temporaryPath, mode)
  })
}

export function replaceWithSymlink(targetPath: string, linkTarget: string): Promise<void> {
  return replaceEntry(targetPath, (temporaryPath) => symlink(linkTarget, temporaryPath))
}
