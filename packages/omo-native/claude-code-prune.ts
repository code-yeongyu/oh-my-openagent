import { existsSync, readdirSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { cachedExecutablePath, claudeCodeCacheRoot } from "../omo-senpi/src/components/claude-code/executable-path"
import { CLAUDE_CODE_PIN_FILE, readClaudeCodePin } from "../omo-senpi/src/components/claude-code/index"
import { isRealDirectory, type RuntimePruneResult } from "./runtime-prune"

/**
 * Removes the shared Claude Code copies that no runtime beside `runtimeDir` pins. The runtime prune keeps every
 * runtime a live session runs, so a copy a session may still start stays with it. Trees another prune has renamed
 * count as well, because it may put them back.
 */
export function pruneClaudeCode(runtimeDir: string): RuntimePruneResult["failed"] {
  const cacheRoot = claudeCodeCacheRoot(runtimeDir)
  const packages = entriesOf(cacheRoot)
  if (packages.length === 0) return []
  const pinned = new Set<string>()
  try {
    const root = dirname(runtimeDir)
    for (const entry of readdirSync(root)) {
      const pin = readClaudeCodePin(join(root, entry))
      if (pin !== undefined) pinned.add(dirname(cachedExecutablePath(cacheRoot, pin, process.platform)))
      else if (existsSync(join(root, entry, CLAUDE_CODE_PIN_FILE))) return []
    }
  } catch {
    // Without every pin there is no telling which copies are unused.
    return []
  }
  const failed: { version: string; reason: string }[] = []
  for (const name of packages) {
    for (const version of entriesOf(join(cacheRoot, name))) {
      const directory = join(cacheRoot, name, version)
      if (pinned.has(directory)) continue
      try {
        rmSync(directory, { recursive: true, force: true })
      } catch (error) {
        // Windows refuses to delete a running executable; a later launch retries.
        const code = (error as NodeJS.ErrnoException).code
        if (process.platform === "win32" && (code === "EBUSY" || code === "EPERM")) continue
        failed.push({ version, reason: errorMessage(error) })
      }
    }
  }
  return failed
}

// Nothing behind a link is listed, so nothing outside the omo home is deleted.
function entriesOf(directory: string): string[] {
  try {
    return isRealDirectory(directory) ? readdirSync(directory) : []
  } catch {
    return []
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
