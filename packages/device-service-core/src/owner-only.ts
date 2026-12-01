import { makeDir, posixSecureFile, type SecureFile, writeSecretFile } from "./local-api/access.ts"
import { currentUserSid } from "./local-api/dacl.ts"
import { windowsSecureFile } from "./release/windows-dacl.ts"

export { makeDir, type SecureFile, writeSecretFile }

/**
 * An owner-only entry on this platform: on Windows the exact protected DACL (one FullControl ACE for this user, read
 * back), where POSIX mode bits restrict nothing; elsewhere this uid's own entry at 0700/0600. Throws
 * insecure_state_dir when the protection cannot be applied or does not hold.
 */
export const platformSecure: SecureFile =
  process.platform === "win32"
    ? async (path, kind, origin) => windowsSecureFile(await currentUserSid())(path, kind, origin)
    : posixSecureFile
