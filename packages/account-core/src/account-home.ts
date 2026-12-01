import { accessSync, constants, mkdirSync } from "node:fs"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { systemPlatformFacts, userRecordHome } from "@oh-my-opencode/utils/account-record-home"
import { join, posix, win32 } from "node:path"

export { type PlatformFacts, systemPlatformFacts, userRecordHome } from "@oh-my-opencode/utils/account-record-home"

/** What the default lock home is chosen from. Tests and fixtures pass their own; there is no environment override (#12978). */
export interface AccountFacts {
  /** The home the OS user record names, independent of $HOME and %USERPROFILE%; undefined when the OS cannot say. */
  readonly recordHome: () => string | undefined
  /** $HOME or %USERPROFILE%: the lock home before #12978, and the fallback when the record's home cannot hold the lock. */
  readonly homedir: () => string
  /** Creates the lock directory and proves it writable, or throws. */
  readonly prepareLockDirectory: (directory: string) => void
  readonly warn: (message: string) => void
}

export const lockDirectoryIn = (home: string): string => join(home, ".omo", "session-locks")

/**
 * The record's home when it can hold the lock; otherwise today's homedir() with one warning, so a read-only or missing
 * account home never fails a sign-in because of where the lock lives.
 */
export function chooseLockHome(facts: AccountFacts): string {
  const home = facts.homedir()
  const record = facts.recordHome()
  if (record === undefined || record === home) return home
  try {
    facts.prepareLockDirectory(lockDirectoryIn(record))
    return record
  } catch (error) {
    const reason = error instanceof Error && "code" in error ? String(error.code) : String(error)
    facts.warn(
      `omo: the account home ${record} cannot hold the credential lock (${reason}); using ${home}. A process started with another HOME may refresh the same sign-in at the same time (#12978).`,
    )
    return home
  }
}

export const systemAccountFacts: AccountFacts = {
  recordHome: () => userRecordHome(systemPlatformFacts),
  homedir: userHomeDir,
  prepareLockDirectory: (directory) => {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    accessSync(directory, constants.W_OK)
  },
  warn: (message) => process.stderr.write(`${message}\n`),
}

/** Names the lock home of a CLI child a test starts; read only in a process whose credential store is a test stand-in. */
export const TEST_LOCK_HOME_ENV = "OMO_TEST_CREDENTIAL_LOCK_HOME"
const INJECTED_SECRETS = Symbol.for("omo.test.injectedSecrets")

/**
 * The lock home a test hands to the real CLI it starts as a child, whose in-process facts the test cannot replace.
 * Honored only when the process's Bun.secrets carries the stand-in marker that the test preload (test-hermetic-home.ts)
 * and the launcher-child fixtures set: such a process holds no real credential, so moving its lock cannot split one.
 * A production process never has the marker and ignores the variable. An override it honored would put two processes of
 * one OS user on different locks for the same sign-in again, which is #12978 itself.
 */
export function testLockHome(env: Readonly<Record<string, string | undefined>>, secrets: unknown): string | undefined {
  const home = env[TEST_LOCK_HOME_ENV]
  if (home === undefined || !(posix.isAbsolute(home) || win32.isAbsolute(home))) return undefined
  const marked =
    typeof secrets === "object" &&
    secrets !== null &&
    (secrets as { readonly [INJECTED_SECRETS]?: unknown })[INJECTED_SECRETS] === true
  return marked ? home : undefined
}

let facts = systemAccountFacts
let chosen: string | undefined

/** Where every process of this OS user meets on one credential lock, chosen once per process (#12978). */
export function accountHome(): string {
  chosen ??= testLockHome(process.env, typeof Bun === "undefined" ? undefined : Bun.secrets) ?? chooseLockHome(facts)
  return chosen
}

/** Test preloads and fixtures only; returns the facts it replaced. */
export function useAccountFacts(next: AccountFacts): AccountFacts {
  const previous = facts
  facts = next
  chosen = undefined
  return previous
}
