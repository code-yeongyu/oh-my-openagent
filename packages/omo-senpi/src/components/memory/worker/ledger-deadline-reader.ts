import { readFileSync, statSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

type LedgerDeadline = { readonly queued?: boolean; readonly deadlineAt: number }

function ledgerFileStamp(path: string): string | undefined {
  try {
    const info = statSync(path, { bigint: true })
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`
  } catch (error) {
    if (!(error instanceof Error)) throw error
    return undefined
  }
}

/**
 * Reads the parent's completion deadline from the live run ledger: none while the run is queued.
 * It runs inside timer, fs.watch and promise-executor callbacks, where a throw would be an uncaught
 * exception in the user's session, so a failed read (a Windows sharing error mid-rename, a torn or
 * missing file) keeps the last deadline it read instead of throwing; the next read retries.
 * An unchanged ledger (same device, inode, size and timestamps) is not read or parsed again, so an
 * idle waiter pays one stat per check instead of a full read and decode.
 */
export function createLedgerDeadlineReader(
  runDir: string,
  marginMs: number,
  read: (path: string) => string = (path) => readFileSync(path, "utf8"),
): () => number | undefined {
  const ledgerPath = join(runDir, "ledger.json")
  let lastRead: number | undefined
  let lastStamp: string | undefined
  return () => {
    const stamp = ledgerFileStamp(ledgerPath)
    if (stamp !== undefined && stamp === lastStamp) return lastRead
    try {
      const current = JSON.parse(read(ledgerPath)) as LedgerDeadline
      lastRead = current.queued === true ? undefined : current.deadlineAt + marginMs
      lastStamp = stamp
    } catch (error) {
      if (!(error instanceof Error)) throw error
      lastStamp = undefined
    }
    return lastRead
  }
}
