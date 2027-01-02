import { closeSync, lstatSync, openSync, readdirSync, renameSync, rmSync } from "node:fs"
import { basename, dirname, join, sep } from "node:path"
import { listProcesses } from "./bin/lib/process-list.js"
import { RELEASE_VERSION } from "./release-version"

// Every release provisions ~/.omo/binary-runtime/<version>/ (~250MB) and nothing removed the old ones,
// so a standalone install grew by one runtime per update. A launch prunes the versions older than its
// own, keeping the newest older one for a rollback and any runtime a live process runs.
const RETAINED_PREVIOUS_RUNTIMES = 1
const PRUNE_PREFIX = ".prune-"
const WINDOWS_LAUNCHER = "omo.exe"

export type RuntimePruneResult = {
  readonly removed: readonly string[]
  /** Older runtimes left in place: the retained rollback runtime and every runtime still in use. */
  readonly kept: readonly string[]
  readonly failed: readonly { readonly version: string; readonly reason: string }[]
}

/**
 * Command lines of the processes running on this machine, or undefined when they cannot be listed.
 * An unknown answer prunes nothing: deleting the runtime of a live session would break it mid-run.
 */
export type ListRunningCommands = () => readonly string[] | undefined

export function pruneProvisionedRuntimes(options: {
  readonly root: string
  readonly current: string
  readonly platform?: NodeJS.Platform
  readonly listRunning?: ListRunningCommands
  /** Versions something still names, such as the installed session host unit (#15264 review M1); never removed. */
  readonly keep?: readonly string[]
}): RuntimePruneResult {
  const platform = options.platform ?? process.platform
  const result = { removed: [] as string[], kept: [] as string[], failed: [] as { version: string; reason: string }[] }
  let entries: string[]
  try {
    entries = readdirSync(options.root)
  } catch {
    return result
  }
  // A live pruner may still restore its tree. On Windows a program can run even from an abandoned one.
  for (const entry of entries.filter((name) => name.startsWith(PRUNE_PREFIX))) {
    if (pruneOwnerAlive(entry)) continue
    const directory = join(options.root, entry)
    try {
      if (platform === "win32" && (windowsRuntimeInUse(directory) || !removeWindowsLauncher(directory))) continue
      rmSync(directory, { recursive: true, force: true })
    } catch {
      // Still held (a Windows handle closes late); the next prune retries it.
    }
  }
  const named = new Set(options.keep ?? [])
  const older = entries
    .filter((name) => RELEASE_VERSION.test(name) && Bun.semver.order(name, options.current) < 0)
    .sort((left, right) => Bun.semver.order(right, left))
  // A named runtime is kept on its own account, outside the one rollback runtime.
  result.kept.push(...older.filter((name) => named.has(name)))
  const unnamed = older.filter((name) => !named.has(name))
  result.kept.push(...unnamed.slice(0, RETAINED_PREVIOUS_RUNTIMES))
  const candidates = unnamed.slice(RETAINED_PREVIOUS_RUNTIMES)
  if (candidates.length === 0) return result
  // Windows lets a directory move while a program in it runs, so its programs are checked instead: a process
  // listing would cost seconds on every launch.
  const list = platform === "win32" ? () => [] : (options.listRunning ?? listRunningCommands)
  const running = list()
  if (running === undefined) {
    result.kept.push(...candidates)
    return result
  }
  const renamed: { version: string; directory: string; pruning: string }[] = []
  for (const version of candidates) {
    const directory = join(options.root, version)
    if (runsFrom(running, directory) || (platform === "win32" && windowsRuntimeInUse(directory))) {
      result.kept.push(version)
      continue
    }
    // Rename first so a launch of this version that races the delete re-provisions a whole runtime
    // instead of running from a half-deleted one.
    const pruning = join(options.root, `${PRUNE_PREFIX}${version}-${process.pid}`)
    try {
      renameSync(directory, pruning)
      renamed.push({ version, directory, pruning })
    } catch (error) {
      // Gone since the listing: a concurrent pruner renamed it first and is removing it.
      if (errorCode(error) === "ENOENT") {
        result.removed.push(version)
        continue
      }
      result.kept.push(version)
      if (!(platform === "win32" && isBusy(error))) result.failed.push({ version, reason: errorMessage(error) })
    }
  }
  if (renamed.length === 0) return result
  // Catch a start between the first check and the rename. POSIX argv still names the original
  // directory, while the Windows image must be checked at its new path.
  const after = list()
  for (const { version, directory, pruning } of renamed) {
    if (
      after === undefined ||
      runsFrom(after, directory) ||
      (platform === "win32" && (windowsRuntimeInUse(pruning) || !removeWindowsLauncher(pruning)))
    ) {
      try {
        renameSync(pruning, directory)
        result.kept.push(version)
      } catch (error) {
        result.failed.push({ version, reason: errorMessage(error) })
      }
      continue
    }
    try {
      rmSync(pruning, { recursive: true, force: true })
      result.removed.push(version)
    } catch (error) {
      result.failed.push({ version, reason: errorMessage(error) })
    }
  }
  return result
}

/**
 * Whether a program runs from this folder on Windows: its image can't be opened for writing then. The launcher is
 * looked at first, so an open session costs one failed open per launch. The other programs (engine, helpers, the
 * bundled shell) can outlive it.
 */
function windowsRuntimeInUse(directory: string): boolean {
  try {
    if (!isRealDirectory(directory)) return false
    if (imageRuns(join(directory, WINDOWS_LAUNCHER))) return true
    return readdirSync(directory, { recursive: true, encoding: "utf8" }).some(
      (name) => name.toLowerCase().endsWith(".exe") && imageRuns(join(directory, name)),
    )
  } catch (error) {
    // Gone since the listing: a concurrent pruner has it. Anything else is unclear, so the runtime stays.
    return errorCode(error) !== "ENOENT"
  }
}

function imageRuns(executable: string): boolean {
  try {
    closeSync(openSync(executable, "r+"))
    return false
  } catch (error) {
    return errorCode(error) !== "ENOENT"
  }
}

/** Without its launcher nobody can start the runtime any more. False: it was started just now, and nothing is gone. */
function removeWindowsLauncher(directory: string): boolean {
  try {
    if (isRealDirectory(directory)) rmSync(join(directory, WINDOWS_LAUNCHER), { force: true })
    return true
  } catch {
    return false
  }
}

// A link in the runtime root is removed itself; nothing in its target is looked at or deleted.
export function isRealDirectory(directory: string): boolean {
  return lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() === true
}

// The launcher execs the runtime by its absolute path, so argv[0] starts with the runtime directory.
function runsFrom(commands: readonly string[], directory: string): boolean {
  return commands.some((command) => command.startsWith(`${directory}${sep}`))
}

/**
 * The Windows replace command `omo update` prints moves the running launcher aside to `<launcher>.old`,
 * because Windows cannot overwrite a running executable. A launch of the new version removes it.
 */
export function removeReplacedLauncher(launcher: string, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32") return
  const directory = dirname(launcher)
  const prefix = `${basename(launcher)}.old`
  let entries: string[]
  try {
    entries = readdirSync(directory)
  } catch {
    return
  }
  for (const entry of entries) {
    if (
      entry !== prefix &&
      !(
        entry.startsWith(`${prefix}-`) &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(entry.slice(prefix.length + 1))
      )
    )
      continue
    try {
      rmSync(join(directory, entry), { force: true })
    } catch {
      // A session started from the old launcher still holds it; a later launch retries.
    }
  }
}

// doctor's `ps` listing; an empty one never comes from a real host (this process is running).
function listRunningCommands(): readonly string[] | undefined {
  const commands = listProcesses().map((entry: { command: string }) => entry.command)
  return commands.length === 0 ? undefined : commands
}

// `.prune-<version>-<pid>`: signal 0 probes the pid without touching it; EPERM means it exists.
function pruneOwnerAlive(entry: string): boolean {
  const pid = Number(/-(\d+)$/.exec(entry)?.[1])
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errorCode(error) === "EPERM"
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code
}

export function isBusy(error: unknown): boolean {
  const code = errorCode(error)
  return code === "EBUSY" || code === "EPERM" || code === "EACCES"
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
