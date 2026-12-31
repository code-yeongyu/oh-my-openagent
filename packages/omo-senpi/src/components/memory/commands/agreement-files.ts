import { AGREEMENTS_LOG_FILE, AGREEMENTS_PATH } from "@oh-my-opencode/memory-core"
import { lstat, readFile } from "@oh-my-opencode/memory-core/fs"
import { dirname, join } from "node:path"

export async function readAgreementFile(root: string, file: typeof AGREEMENTS_PATH | typeof AGREEMENTS_LOG_FILE) {
  const path = join(root, file)
  try {
    if (!(await lstat(dirname(path))).isDirectory() || !(await lstat(path)).isFile())
      throw new Error("Expected a regular file")
    return await readFile(path)
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
}

// Restore is a directory swap, not a merge. It must not truncate the log or forget
// a marker that arrived before the corresponding operations.
export async function preservesAgreements(current: string, backup: string): Promise<boolean> {
  const log = await readAgreementFile(current, AGREEMENTS_LOG_FILE)
  const replacement = await readAgreementFile(backup, AGREEMENTS_LOG_FILE)
  if (log && !replacement?.subarray(0, log.length).equals(log)) return false
  const picture = await readAgreementFile(current, AGREEMENTS_PATH)
  const restored = await readAgreementFile(backup, AGREEMENTS_PATH)
  if (!picture) return true
  const lines = new Set(restored?.toString().split(/\r?\n/))
  return picture
    .toString()
    .split(/\r?\n/)
    .every((line) => !line.trim() || lines.has(line))
}
