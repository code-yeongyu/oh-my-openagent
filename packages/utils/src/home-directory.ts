import { homedir } from "node:os"
import * as nodePath from "node:path"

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

/** Names the directory that replaces `<home>/.omo` for one process and everything it starts (#17049). */
export const OMO_HOME_ENV = "OMO_HOME"

/**
 * The omo home: where omo keeps everything it owns for a user - the binary runtime it provisions and runs from, the
 * agent dir, config, caches, logs, account and device-service state. `OMO_HOME` relocates all of it, so an app that
 * bundles omo runs a copy that never reads or writes the user's own `~/.omo`; unset, it is `<home>/.omo`. HOME itself
 * is untouched, so tools omo starts still see the user's real home.
 *
 * Production code resolves every home `.omo` path through this function (plain-JS twin: bin/lib/agent-dir.js);
 * script/omo-home-guard.test.ts enforces that. `home` lets a caller that already holds the user's home pass it; `paths`
 * lets a caller that builds paths for another platform (posix or win32) keep that platform's separators.
 */
export function omoHomeDir(
  env: HomeEnv = process.env,
  home: string = userHomeDir(env),
  paths: Pick<typeof nodePath, "join" | "resolve"> = nodePath,
): string {
  const configured = env[OMO_HOME_ENV]?.trim()
  return configured ? paths.resolve(configured) : paths.join(home, ".omo")
}
