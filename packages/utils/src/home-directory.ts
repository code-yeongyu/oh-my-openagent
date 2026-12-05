import { homedir } from "node:os"

type HomeEnv = Readonly<Record<string, string | undefined>>

/**
 * The user's home directory, read from the environment on every call the way Node's os.homedir() does: HOME on
 * POSIX, USERPROFILE on Windows, and the OS answer when that variable is unset or empty.
 *
 * Bun's os.homedir() keeps the HOME the process started with and ignores a later change, so a process that moves
 * HOME after start (the test preload, a launcher) would still read and write the old home (#15526). Production code
 * resolves the home through this function, never through os.homedir() directly; script/home-directory-guard.test.ts
 * enforces that.
 */
export function userHomeDir(env: HomeEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const fromEnv = platform === "win32" ? env["USERPROFILE"] : env["HOME"]
  return fromEnv ? fromEnv : homedir()
}
