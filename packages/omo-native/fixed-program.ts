import { randomUUID } from "node:crypto"
import {
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"
import { PRIVATE_FDS_ENV } from "./bin/lib/private-fd-table.js"

// macOS files a permission under the real path of the program that asked. The runtime's own copy has the version in
// its path, so every update looked like a new program and asked again (#17902). A launch therefore starts the same
// bytes from one path without a version, and names its versioned copy as argv[0]: process lists, the prune and doctor
// go on seeing which version runs.
type Stamp = { readonly version: string; readonly size: number; readonly ino: number }

export function fixedProgramPath(omoHome: string): string {
  return join(omoHome, "runtime", "omo")
}

/**
 * Puts this version's program at the fixed path and returns that path, or undefined where the versioned copy is to be
 * started as before: on other systems, and when the path cannot be written.
 *
 * No lock: the file is replaced by one rename, so a start sees the old program or the new one, whole. If another
 * version wins the race, that version starts and hands the start back to the copy it was meant for (overtakenProgram).
 */
export function installFixedProgram(input: {
  /** This version's own copy, `<omo home>/binary-runtime/<version>/omo`. */
  readonly runtime: string
  readonly version: string
  readonly omoHome: string
  readonly platform?: NodeJS.Platform
  readonly rename?: typeof renameSync
}): string | undefined {
  if ((input.platform ?? process.platform) !== "darwin") return undefined
  const fixed = fixedProgramPath(input.omoHome)
  const stampPath = `${fixed}.json`
  const installed = readStamp(stampPath)
  if (installed?.version === input.version && isStamped(fixed, installed)) return fixed
  const staged = `${fixed}.tmp-${process.pid}-${randomUUID()}`
  try {
    mkdirSync(dirname(fixed), { recursive: true })
    copyFileSync(input.runtime, staged, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
    chmodSync(staged, 0o755)
    // Renamed over, never moved aside or linked: macOS checks what a running session starts under the path its file has
    // now, so any other name would take the session's permissions away (measured on macOS 15 and 26, #17902).
    // Read before the rename, which keeps both: afterwards the path may already be another version's.
    const { size, ino } = statSync(staged)
    ;(input.rename ?? renameSync)(staged, fixed)
    writeFileSync(stampPath, `${JSON.stringify({ version: input.version, size, ino } satisfies Stamp)}\n`)
    return fixed
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error
    process.stderr.write(`omo: fixed_program_install_failed ${fixed}: ${String(error.code)}\n`)
    removeStaged(staged)
    return undefined
  }
}

/**
 * The fixed file for a service that launchd started from the versioned copy, or undefined where it goes on as it is. A
 * service unit names the versioned copy, so without this the service would ask again after every update. It only takes a
 * file of its own version: installing one is a launch's work, and an older service must not undo it.
 */
export function serviceProgram(input: {
  readonly version: string
  readonly omoHome: string
  readonly env: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
  readonly parentPid?: number
}): string | undefined {
  if ((input.platform ?? process.platform) !== "darwin" || (input.parentPid ?? process.ppid) !== 1) return undefined
  // execve closes descriptors a start was handed (provisioned-handoff.ts); launchd hands over none.
  if (input.env[PRIVATE_FDS_ENV] !== undefined || input.env["SENPI_RPC_HOST_STARTUP_EVENTS"] !== undefined)
    return undefined
  const fixed = fixedProgramPath(input.omoHome)
  const installed = readStamp(`${fixed}.json`)
  return installed?.version === input.version && isStamped(fixed, installed) ? fixed : undefined
}

/**
 * The versioned copy a start was meant for, when another version was put at the fixed path in the moment before it: the
 * hand-off names that copy, so the version that was started goes on and not the one that won.
 */
export function overtakenProgram(input: {
  readonly running: string
  readonly expected: string
  readonly omoHome: string
  /** The copy the hand-off names. */
  readonly meant: string | undefined
  readonly platform?: NodeJS.Platform
}): string | undefined {
  const { meant } = input
  if ((input.platform ?? process.platform) !== "darwin" || meant === undefined || meant === input.expected)
    return undefined
  return basename(input.running) === "omo" &&
    isSameFolder(input.running, fixedProgramPath(input.omoHome)) &&
    existsSync(meant)
    ? meant
    : undefined
}

function isSameFolder(left: string, right: string): boolean {
  try {
    return realpathSync(dirname(left)) === realpathSync(dirname(right))
  } catch {
    return false
  }
}

/** Whatever kept the program from being installed may keep this from working too; the launch goes on either way. */
function removeStaged(path: string): void {
  try {
    rmSync(path, { force: true })
  } catch {
    // Reported above; the file, if there is one, is harmless.
  }
}

function isStamped(path: string, stamp: Stamp): boolean {
  try {
    const { size, ino } = statSync(path)
    return size === stamp.size && ino === stamp.ino
  } catch {
    return false
  }
}

function readStamp(path: string): Stamp | undefined {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (typeof value !== "object" || value === null) return undefined
    const { version, size, ino } = value as Record<string, unknown>
    return typeof version === "string" && typeof size === "number" && typeof ino === "number"
      ? { version, size, ino }
      : undefined
  } catch {
    return undefined
  }
}
