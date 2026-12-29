import { chmod, readdir, rm } from "node:fs/promises"
import { join } from "node:path"

/** Removes a clone. It has the modes of the source, and nothing can be deleted from a folder without write permission. */
export async function removeClone(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true })
  } catch (error) {
    if (!(error instanceof Error && "code" in error && ["EACCES", "EPERM"].includes(String(error.code)))) throw error
    await openFolders(path)
    await rm(path, { recursive: true, force: true })
  }
}

/** Folders only: a file may be a hard link to one of the source's, which would change with it. */
export async function openFolders(path: string): Promise<void> {
  await chmod(path, 0o700)
  for (const entry of await readdir(path, { withFileTypes: true }))
    if (entry.isDirectory()) await openFolders(join(path, entry.name))
}
