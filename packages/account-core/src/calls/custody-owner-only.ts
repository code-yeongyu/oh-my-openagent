import { lstat, readFile, rm, writeFile } from "node:fs/promises"
import { userInfo } from "node:os"
import { join } from "node:path"
import type { OwnerOnlyEntry, OwnerOnlyPass } from "@oh-my-opencode/device-service-core/owner-only"

// The custody log's owner-only protection on Windows (#15784), where mode bits restrict nothing. The verified pass (the
// exact protected DACL on the log's directory and the log, read back, in one PowerShell process) runs only when this
// directory has no current marker; files created in the directory afterwards inherit its owner-only ACE. The marker lives
// inside the protected directory, is written only after a verified pass, and names that directory's identity and the
// account the pass verified, so a recreated directory or another account's marker never counts. It expires after 7 days.
// A pass that fails leaves no marker: the record is still written (as 5.1.90 wrote it), with one warning per process.

export const OWNER_ONLY_MARKER = ".owner-only"
export const OWNER_ONLY_MARKER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

type Marker = { readonly dir: string; readonly sid: string; readonly account: string; readonly at: string }

export type CustodyOwnerOnly = {
  /** Makes `dir` (and `file`, when it exists) owner-only unless a current marker says it already is. Never throws. */
  readonly ensure: (dir: string, file: string) => Promise<void>
  /** Drops the marker, so the next `ensure` verifies again (after an append failed). */
  readonly forget: (dir: string) => Promise<void>
}

const identityOf = async (path: string): Promise<string | undefined> => {
  try {
    const entry = await lstat(path, { bigint: true })
    return `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`
  } catch {
    return undefined
  }
}

const readMarker = async (dir: string): Promise<Marker | undefined> => {
  try {
    const value: unknown = JSON.parse(await readFile(join(dir, OWNER_ONLY_MARKER), "utf8"))
    if (typeof value !== "object" || value === null) return undefined
    const { dir: id, sid, account, at } = value as Record<string, unknown>
    return typeof id === "string" && typeof sid === "string" && typeof account === "string" && typeof at === "string"
      ? { dir: id, sid, account, at }
      : undefined
  } catch {
    return undefined
  }
}

/** The account a Windows process runs as, `DOMAIN\user`, the form the verified pass reports. */
const windowsAccount = (): string => `${process.env["USERDOMAIN"] ?? ""}\\${userInfo().username}`

const warned = new Set<string>()

export function custodyOwnerOnly(options: {
  readonly pass: OwnerOnlyPass
  readonly account?: () => string
  readonly now?: () => number
  readonly warn?: (line: string) => void
}): CustodyOwnerOnly {
  const account = options.account ?? windowsAccount
  const now = options.now ?? Date.now
  const warn = options.warn ?? ((line: string) => process.stderr.write(`${line}\n`))
  const current = async (dir: string): Promise<boolean> => {
    const marker = await readMarker(dir)
    if (marker === undefined) return false
    const age = now() - Date.parse(marker.at)
    return (
      marker.dir === (await identityOf(dir)) &&
      marker.account.toLowerCase() === account().toLowerCase() &&
      age >= 0 &&
      age < OWNER_ONLY_MARKER_MAX_AGE_MS
    )
  }
  return {
    async ensure(dir, file) {
      if (await current(dir)) return
      const entries: OwnerOnlyEntry[] = [{ path: dir, kind: "dir" }]
      if ((await identityOf(file)) !== undefined) entries.push({ path: file, kind: "file" })
      try {
        const verified = await options.pass(entries)
        const id = await identityOf(dir)
        if (id === undefined) return
        const marker: Marker = {
          dir: id,
          sid: verified.sid,
          account: verified.account,
          at: new Date(now()).toISOString(),
        }
        await writeFile(join(dir, OWNER_ONLY_MARKER), `${JSON.stringify(marker)}\n`, { mode: 0o600 })
      } catch {
        if (warned.has(dir)) return
        warned.add(dir)
        warn(`omo: ${dir} could not be made readable by this account only; the custody log is written there as before.`)
      }
    },
    async forget(dir) {
      await rm(join(dir, OWNER_ONLY_MARKER), { force: true }).catch(() => undefined)
    },
  }
}
