import { chmodSync, lstatSync, mkdirSync } from "node:fs"
import { dirname, resolve } from "node:path"

const PRIVATE_DIRECTORY_MODE = 0o700

/**
 * Creates `directory` and every missing parent as 0700 whatever the umask (omo#12194). The task store index lives
 * at `<agentDir>/rpc/task-stores.json`, and its lock is the first writer of `<agentDir>/rpc` on a fresh agent dir;
 * senpi's RPC host takes that directory as part of its key root and refuses it once group or others can write it, so
 * a plain `mkdir -p` under umask 0002 kept the task daemon from starting.
 *
 * Only directories this call created are re-moded. An existing one keeps its mode, so a loose directory this process
 * did not make is still refused by the key-root check with its `chmod go-w` hint; one another process creates first
 * (EEXIST) is not ours either. The missing parents come from an `lstat` walk that stops at the filesystem root, not
 * from comparing paths with a recursive `mkdir`'s report, which need not spell the path the same way on Windows.
 */
export function ensurePrivateDirectory(directory: string): void {
  for (const missing of missingDirectories(resolve(directory))) {
    try {
      mkdirSync(missing, { mode: PRIVATE_DIRECTORY_MODE })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue
      throw error
    }
    chmodSync(missing, PRIVATE_DIRECTORY_MODE)
  }
}

function missingDirectories(directory: string): string[] {
  const missing: string[] = []
  for (let current = directory; lstatSync(current, { throwIfNoEntry: false }) === undefined;) {
    missing.unshift(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return missing
}
