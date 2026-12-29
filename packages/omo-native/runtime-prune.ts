import { readdirSync, readlinkSync, renameSync, rmSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { listProcesses } from "./bin/lib/process-list.js"
import { RELEASE_VERSION } from "./release-version"
import {
  createProcessSnapshot,
  foldCase,
  inspectTargetFolder,
  isTargetInUse,
  normalizeComparisonPath,
  parsePruneVersion,
  resolveRootIdentity,
  type RunningProcess,
  type RunningProcessInput,
  type TargetFolder,
} from "./runtime-prune-identity"

// Every release provisions ~/.omo/binary-runtime/<version>/ (~250MB) and nothing removed the old ones,
// so a standalone install grew by one runtime per update. A launch prunes the versions older than its
// own, keeping the newest older one for a rollback and any runtime a live process runs.
const RETAINED_PREVIOUS_RUNTIMES = 1
const PRUNE_PREFIX = ".prune-"

export type RuntimePruneResult = {
  readonly removed: readonly string[]
  /** Older runtimes left in place: the retained rollback runtime and every runtime still in use. */
  readonly kept: readonly string[]
  readonly failed: readonly { readonly version: string; readonly reason: string }[]
}

/**
 * Running processes (command lines or structured entries with pid/exe) on this machine, or undefined
 * when they cannot be listed. An unknown answer prunes nothing: deleting the runtime of a live
 * session would break it mid-run.
 */
export type ListRunningCommands = () => readonly RunningProcessInput[] | undefined

export function pruneProvisionedRuntimes(options: {
  readonly root: string
  readonly current: string
  readonly platform?: NodeJS.Platform
  readonly listRunning?: ListRunningCommands
  /** Versions something still names, such as the installed session host unit (#15264 review M1); never removed. */
  readonly keep?: readonly string[]
}): RuntimePruneResult {
  const platform = options.platform ?? process.platform
  // `platform` selects the policy; the root is a real folder, so a Windows host spells its paths the Windows way.
  const pathPlatform = process.platform === "win32" ? "win32" : platform
  const result = { removed: [] as string[], kept: [] as string[], failed: [] as { version: string; reason: string }[] }
  let entries: string[]
  try {
    entries = readdirSync(options.root)
  } catch {
    return result
  }
  const older = entries
    .filter((name) => RELEASE_VERSION.test(name) && Bun.semver.order(name, options.current) < 0)
    .sort((left, right) => Bun.semver.order(right, left))
  // Resolve the canonical root once. If the real path cannot be resolved, fail closed and prune nothing.
  const rootIdentity = resolveRootIdentity(options.root, pathPlatform)
  if (rootIdentity === undefined) {
    result.kept.push(...older)
    return result
  }
  const deadLeftovers = entries.filter((name) => name.startsWith(PRUNE_PREFIX) && !pruneOwnerAlive(name))
  const named = new Set(options.keep ?? [])
  // A named runtime is kept on its own account, outside the one rollback runtime.
  result.kept.push(...older.filter((name) => named.has(name)))
  const unnamed = older.filter((name) => !named.has(name))
  result.kept.push(...unnamed.slice(0, RETAINED_PREVIOUS_RUNTIMES))
  const candidates = unnamed.slice(RETAINED_PREVIOUS_RUNTIMES)
  if (deadLeftovers.length === 0 && candidates.length === 0) return result

  // Windows refuses to rename a directory while a file inside it is open, which covers a running
  // runtime without a CIM query that costs seconds on every launch.
  const list = platform === "win32" ? () => [] : (options.listRunning ?? (() => listRunningProcesses(platform)))
  const running = list()
  if (running === undefined) {
    result.kept.push(...candidates)
    return result
  }
  const targetHints = [
    ...candidates,
    ...deadLeftovers,
    ...deadLeftovers.map((entry) => parsePruneVersion(entry)).filter((value): value is string => value !== undefined),
  ]
  const snapshot = createProcessSnapshot(running, pathPlatform, targetHints)

  // A prune interrupted between its rename and its delete leaves a renamed tree. Check both its owner
  // pid (above) and whether any live process still runs from it before removing (#17672).
  for (const entry of deadLeftovers) {
    const inspected = inspectTargetFolder(rootIdentity.realRoot, entry, pathPlatform)
    if (inspected.kind !== "ok") continue
    const leftoverVersion = parsePruneVersion(entry)
    if (isTargetInUse(snapshot, rootIdentity, inspected.target, leftoverVersion, pathPlatform)) continue
    try {
      rmSync(join(rootIdentity.realRoot, entry), { recursive: true, force: true })
    } catch {
      // Still held (a Windows handle closes late); the next prune retries it.
    }
  }

  if (candidates.length === 0) return result
  const renamed: { version: string; directory: string; pruning: string; target: TargetFolder }[] = []
  for (const version of candidates) {
    const directory = join(rootIdentity.realRoot, version)
    const inspected = inspectTargetFolder(rootIdentity.realRoot, version, pathPlatform)
    if (inspected.kind === "missing") {
      result.removed.push(version)
      continue
    }
    if (inspected.kind === "unknown") {
      result.kept.push(version)
      continue
    }
    if (isTargetInUse(snapshot, rootIdentity, inspected.target, version, pathPlatform)) {
      result.kept.push(version)
      continue
    }
    // Rename first so a launch of this version that races the delete re-provisions a whole runtime
    // instead of running from a half-deleted one.
    const pruning = join(rootIdentity.realRoot, `${PRUNE_PREFIX}${version}-${process.pid}`)
    try {
      renameSync(directory, pruning)
      renamed.push({ version, directory, pruning, target: inspected.target })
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
  // A runtime started between the listing above and its rename still runs from the old path or the
  // renamed inode. Once renamed, nothing new can start there, so one more listing catches every such
  // process; its runtime goes back before it loads a file lazily. An unreadable second listing keeps
  // every runtime.
  const after = list()
  const afterHints = renamed.flatMap(({ version, pruning }) => [version, basename(pruning)])
  const afterSnapshot = after === undefined ? undefined : createProcessSnapshot(after, pathPlatform, afterHints)
  for (const { version, directory, pruning, target } of renamed) {
    const targetAfter: TargetFolder = {
      ...target,
      normPruningPath: normalizeComparisonPath(pruning, pathPlatform),
    }
    if (afterSnapshot === undefined || isTargetInUse(afterSnapshot, rootIdentity, targetAfter, version, pathPlatform)) {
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
 * The Windows replace command `omo update` prints moves the running launcher aside to `<launcher>.old`,
 * because Windows cannot overwrite a running executable. A launch of the new version removes it.
 */
export function removeReplacedLauncher(launcher: string, platform: NodeJS.Platform = process.platform): void {
  if (platform !== "win32") return
  const directory = dirname(launcher)
  const prefix = foldCase(`${basename(launcher)}.old`, platform)
  let entries: string[]
  try {
    entries = readdirSync(directory)
  } catch {
    return
  }
  for (const entry of entries) {
    const folded = foldCase(entry, platform)
    if (
      folded !== prefix &&
      !(
        folded.startsWith(`${prefix}-`) &&
        /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(folded.slice(prefix.length + 1))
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

function readProcExe(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  try {
    return readlinkSync(`/proc/${pid}/exe`)
  } catch {
    return undefined
  }
}

// doctor's `ps` listing enriched with /proc/<pid>/exe on Linux; an empty one never comes from a real
// host (this process is running).
function listRunningProcesses(platform: NodeJS.Platform): readonly RunningProcess[] | undefined {
  const entries = listProcesses()
  if (entries.length === 0) return undefined
  if (platform !== "linux") {
    return entries.map((entry: { pid: number; command: string }) => ({ pid: entry.pid, command: entry.command }))
  }
  return entries.map((entry: { pid: number; command: string }) => ({
    pid: entry.pid,
    command: entry.command,
    exe: readProcExe(entry.pid),
  }))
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
