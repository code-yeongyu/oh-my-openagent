import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { makeDir, posixSecureFile, type SecureFile, writeSecretFile } from "./local-api/access.ts"
import { currentUserSid } from "./local-api/dacl.ts"
import {
  type OwnerOnlyEntry,
  type OwnerOnlyVerified,
  windowsOwnerOnlyPass,
  windowsSecureFile,
} from "./release/windows-dacl.ts"
import {
  FfiCallError,
  ffiOwnerOnlyPass,
  loadWindowsSecurityApi,
  type WindowsSecurityApi,
} from "./release/windows-dacl-ffi.ts"

export { makeDir, type OwnerOnlyEntry, type OwnerOnlyVerified, type SecureFile, writeSecretFile }

/** A verified owner-only pass over several entries at once; answers who it verified them for. */
export type OwnerOnlyPass = (entries: readonly OwnerOnlyEntry[]) => Promise<OwnerOnlyVerified>

type InProcessPass = (entries: readonly OwnerOnlyEntry[]) => OwnerOnlyVerified

/**
 * The in-process pass, if this process can run it: bun:ffi loads and a pass over a fresh temporary directory and file
 * reads back exact. Settled once per process; undefined under node, or when either step fails.
 */
export const chooseInProcessPass = async (
  load: () => Promise<WindowsSecurityApi | undefined> = loadWindowsSecurityApi,
): Promise<InProcessPass | undefined> => {
  const api = await load()
  if (api === undefined) return undefined
  const dir = await mkdtemp(join(tmpdir(), "omo-owner-only-"))
  try {
    const file = join(dir, "self-test")
    await writeFile(file, "")
    ffiOwnerOnlyPass(api, [
      { path: dir, kind: "dir" },
      { path: file, kind: "file" },
    ])
    return (entries) => ffiOwnerOnlyPass(api, entries)
  } catch {
    return undefined
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

/**
 * The owner-only pass over a set of entries (#15784): in-process when chooseInProcessPass found it works, else (or when
 * one of its Win32 calls fails mid-pass) the whole pass again in one PowerShell process. A DACL that is not exact is
 * never retried on the other path: insecure_state_dir propagates.
 */
export const ownerOnlyWithFallback = (
  inProcess: Promise<InProcessPass | undefined>,
  powerShell: OwnerOnlyPass = (entries) => windowsOwnerOnlyPass(entries),
): OwnerOnlyPass => {
  return async (entries) => {
    const pass = await inProcess
    if (pass !== undefined) {
      try {
        return pass(entries)
      } catch (error) {
        if (!(error instanceof FfiCallError)) throw error
      }
    }
    return powerShell(entries)
  }
}

let inProcessChoice: Promise<InProcessPass | undefined> | undefined

/** The Windows owner-only pass; undefined elsewhere, where the entry's own mode bits are the protection. */
export const windowsOwnerOnly: OwnerOnlyPass | undefined =
  process.platform === "win32"
    ? (entries) => ownerOnlyWithFallback((inProcessChoice ??= chooseInProcessPass()))(entries)
    : undefined

/**
 * An owner-only entry on this platform: on Windows the exact protected DACL (one FullControl ACE for this user, read
 * back), where POSIX mode bits restrict nothing; elsewhere this uid's own entry at 0700/0600. Throws
 * insecure_state_dir when the protection cannot be applied or does not hold.
 */
export const platformSecure: SecureFile =
  process.platform === "win32"
    ? async (path, kind, origin) => windowsSecureFile(await currentUserSid())(path, kind, origin)
    : posixSecureFile
