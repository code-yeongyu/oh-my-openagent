import { makeDir, posixSecureFile, type SecureFile, writeSecretFile } from "./local-api/access.ts"
import { currentUserSid } from "./local-api/dacl.ts"
import {
  type OwnerOnlyEntry,
  type OwnerOnlyVerified,
  windowsOwnerOnlyPass,
  windowsSecureFile,
} from "./release/windows-dacl.ts"

export { makeDir, type OwnerOnlyEntry, type OwnerOnlyVerified, type SecureFile, writeSecretFile }

/** A verified owner-only pass over several entries at once; answers who it verified them for. */
export type OwnerOnlyPass = (entries: readonly OwnerOnlyEntry[]) => Promise<OwnerOnlyVerified>

/**
 * The Windows owner-only pass: the exact protected DACL on every entry, read back, in one PowerShell process (#15784).
 * Undefined elsewhere, where the entry's own mode bits are the protection.
 */
export const windowsOwnerOnly: OwnerOnlyPass | undefined =
  process.platform === "win32" ? (entries) => windowsOwnerOnlyPass(entries) : undefined

/**
 * An owner-only entry on this platform: on Windows the exact protected DACL (one FullControl ACE for this user, read
 * back), where POSIX mode bits restrict nothing; elsewhere this uid's own entry at 0700/0600. Throws
 * insecure_state_dir when the protection cannot be applied or does not hold.
 */
export const platformSecure: SecureFile =
  process.platform === "win32"
    ? async (path, kind, origin) => windowsSecureFile(await currentUserSid())(path, kind, origin)
    : posixSecureFile
