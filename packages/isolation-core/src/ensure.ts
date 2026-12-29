import { randomBytes } from "node:crypto"
import { lstat, mkdir, rename, rm, writeFile } from "node:fs/promises"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { dirname, join } from "node:path"
import { IsolationUnavailableError, resolveCandidates, type BackendKind, type IsolationBackend } from "./backend"
import { chooseBaseDir } from "./base-dir"
import { markStarted } from "./backend-marker"
import { RETAINED_FILE, SAVED_FILE, writeOwnerMarker, type IsolationOwner } from "./owner"
import { detachGitDir, scanNestedGitDirs, type NestedGitResult } from "./git/detach-git-dir"
import { exists, git, gitResult } from "./git/command"

export interface IsolationHandle {
  readonly mergedDir: string
  readonly baseDir: string
  readonly backend: BackendKind
  readonly fellBack: boolean
  /** Why each backend tried before this one could not be used, on one line. */
  readonly fallbackReason: string | null
  readonly strategy_detail?: string
  readonly nested_git_rewritten: string[]
  readonly nested_git_skipped: string[]
  readonly stop: (mergedDir: string) => Promise<void>
  readonly relocate?: (from: string, to: string) => Promise<void>
}

export interface EnsureIsolationOptions {
  readonly repoRoot: string
  readonly id: string
  readonly preferred?: BackendKind | "auto"
  readonly backends: readonly IsolationBackend[]
  readonly platform?: NodeJS.Platform
  readonly homeDir?: string
  readonly owner?: IsolationOwner
  readonly maxCopyBytes?: number
}

export class IsolationExistsError extends Error {
  readonly name = "IsolationExistsError"
  readonly code = "isolation_exists"
}

export async function relocateSandbox(
  backend: Pick<IsolationBackend, "relocate">,
  from: string,
  to: string,
): Promise<void> {
  if (backend.relocate) await backend.relocate(from, to)
  else await rename(from, to)
}

export async function ensureIsolation(options: EnsureIsolationOptions): Promise<IsolationHandle> {
  const { repoRoot, id, backends } = options
  const { baseDir, crossDevice } = await chooseBaseDir(repoRoot, options.homeDir ?? userHomeDir(), id)
  const { candidates } = resolveCandidates(options.platform ?? process.platform, options.preferred)
  const creating = `${baseDir}.creating-${process.pid}`
  const merged = join(creating, "m")
  try {
    await lstat(baseDir)
    throw new IsolationExistsError(`Isolation already exists: ${baseDir}`)
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
  }
  const unavailable: string[] = []
  const passOver = (kind: BackendKind, reason: string) =>
    unavailable.push(`${kind}: ${reason.trim().replace(/\s+/g, " ").slice(0, 300)}`)
  for (const [index, kind] of candidates.entries()) {
    const backend = backends.find((entry) => entry.kind === kind)
    if (!backend) {
      passOver(kind, "no implementation")
      continue
    }
    try {
      const probe = await backend.probe(repoRoot, {
        id,
        baseDir: creating,
        crossDevice,
        maxCopyBytes: options.maxCopyBytes,
      })
      if (!probe.available) throw new IsolationUnavailableError(probe.reason ?? `${kind} is unavailable`)
      if (crossDevice && backend.clonesTree) throw new IsolationUnavailableError(`${kind} requires the same device`)
    } catch (error) {
      if (!(error instanceof IsolationUnavailableError)) throw error
      passOver(kind, error.message)
      continue
    }
    await mkdir(dirname(baseDir), { recursive: true })
    // Exclusive creation prevents another ensure in this process from deleting an active clone.
    await mkdir(creating)
    let startAttempted = false
    try {
      await writeOwnerMarker(creating, id, options.owner)
      await writeFile(join(creating, ".omo-isolation-backend.json"), JSON.stringify({ backend: kind }))
      startAttempted = true
      let detail: void | { strategy_detail: string }
      let nested: NestedGitResult = { nested_git_rewritten: [], nested_git_skipped: [] }
      const common = (await exists(join(repoRoot, ".git")))
        ? (await git(repoRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).toString().trim()
        : join(repoRoot, ".git")
      for (let attempt = 0; attempt < 2; attempt++) {
        detail = await backend.start(repoRoot, merged, {
          id,
          baseDir: creating,
          crossDevice,
          maxCopyBytes: options.maxCopyBytes,
        })
        await markStarted(creating, kind)
        const detached = await detachGitDir(merged, common)
        nested = await scanNestedGitDirs(merged)
        if (detached === "no-git") break
        const status = await gitResult(merged, ["status", "--porcelain"])
        if (status.code === 0) break
        if (attempt === 1) throw new Error(`Git snapshot inconsistent after retry: ${status.stderr}`)
        await backend.stop(merged)
        // Mount backends may remove the whole base during teardown.
        await mkdir(creating, { recursive: true })
        await writeOwnerMarker(creating, id, options.owner)
        await writeFile(join(creating, ".omo-isolation-backend.json"), JSON.stringify({ backend: kind }))
      }
      await relocateSandbox(backend, creating, baseDir)
      return {
        baseDir,
        mergedDir: join(baseDir, "m"),
        backend: kind,
        fellBack: index > 0,
        fallbackReason: unavailable.length ? unavailable.join("; ") : null,
        strategy_detail: detail!?.strategy_detail,
        ...nested,
        stop: (path) => backend.stop(path),
        relocate: backend.relocate ? (from, to) => backend.relocate!(from, to) : undefined,
      }
    } catch (error) {
      if (startAttempted) {
        try {
          await backend.stop(merged)
        } catch (stopError) {
          throw new AggregateError([error, stopError], `Isolation teardown failed: ${creating}`)
        }
      }
      await rm(creating, { recursive: true, force: true })
      if (!(error instanceof IsolationUnavailableError)) throw error
      passOver(kind, error.message)
    }
  }
  throw new IsolationUnavailableError(unavailable.join("; ") || "No isolation backend is available")
}

export async function cleanupIsolation(handle: IsolationHandle): Promise<void> {
  await handle.stop(handle.mergedDir)
  await rm(handle.baseDir, { recursive: true, force: true })
}

/**
 * Records in the clone itself that the child's work reached the artifacts and nothing was left behind. The clone root is
 * shared by every project, and only the project that ran the child has its record, so any other sweep goes by this.
 */
export async function markIsolationSaved(baseDir: string): Promise<void> {
  await writeFile(join(baseDir, SAVED_FILE), JSON.stringify({ saved_at: Date.now() }))
}

export async function retainIsolation(
  handle: Pick<IsolationHandle, "baseDir" | "relocate">,
  reason: string,
): Promise<string> {
  const retained = `${handle.baseDir}.retained-${Date.now()}-${randomBytes(6).toString("hex")}`
  await writeFile(join(handle.baseDir, RETAINED_FILE), JSON.stringify({ reason }))
  await relocateSandbox(handle, handle.baseDir, retained)
  return retained
}
