import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import lockfile from "proper-lockfile"
import { log } from "../logger"

class McpOAuthRefreshLockError extends Error {
  constructor(cause: unknown) {
    super("Another process holds the OAuth token lock for this server; refresh was not attempted", { cause })
    this.name = "McpOAuthRefreshLockError"
  }
}

/**
 * Serializes read-refresh-write of one server's token file across processes, so
 * a rotating refresh token is spent once. Acquisition is retried for about 10 s;
 * a holder that dies leaves a lock that goes stale after 60 s.
 */
export async function withTokenFileLock<T>(tokenPath: string, run: () => Promise<T>): Promise<T> {
  mkdirSync(dirname(tokenPath), { recursive: true, mode: 0o700 })
  let release: () => Promise<void>
  try {
    release = await lockfile.lock(tokenPath, {
      realpath: false,
      stale: 60_000,
      update: 5_000,
      retries: { retries: 200, factor: 1, minTimeout: 50, maxTimeout: 50 },
      onCompromised: (error: Error) => log("[mcp-oauth] token lock was compromised", { error: error.message }),
    })
  } catch (error) {
    throw new McpOAuthRefreshLockError(error)
  }
  try {
    return await run()
  } finally {
    await release()
  }
}
