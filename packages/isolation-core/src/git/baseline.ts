import { lstat, readdir } from "node:fs/promises"
import { join, relative, sep } from "node:path"
import { runBaselineRead, type BaselineCaptureOptions } from "./baseline-read"
import { exists } from "./command"
import {
  captureSubmoduleStates,
  isUnreadable,
  parkedCommits,
  submodulePaths,
  type SubmoduleState,
  hiddenFiles,
  captureUncarriedRepos,
  type UncarriedRepos,
} from "./submodules"

import { type ParkedState, readParkedState } from "./parked-work"
import { captureSubmoduleTraces, type SubmoduleTraces } from "./submodule-traces"

export type { BaselineCaptureOptions, BaselineReadRetryDetails } from "./baseline-read"

export const ISOLATION_BASELINE_MAX_CONTENT_BYTES = 1024 * 1024 * 1024
export class IsolationBaselineTooLargeError extends Error {
  constructor(
    readonly repoRoot: string,
    readonly contentBytes: number | undefined,
    readonly budgetBytes = ISOLATION_BASELINE_MAX_CONTENT_BYTES,
  ) {
    super(
      `Working tree at ${repoRoot} exceeds the ${budgetBytes}-byte isolation snapshot budget. Commit or gitignore bulk content before isolation.`,
    )
    this.name = "IsolationBaselineTooLargeError"
  }
}
export interface RepoBaseline {
  repoRoot: string
  headCommit: string
  staged: string
  unstaged: string
  untrackedFiles: string[]
  untrackedPatch: string
}
export interface WorktreeBaseline {
  root: RepoBaseline
  nested: { relativePath: string; baseline: RepoBaseline }[]
  /** The submodules of the child's own copy before it ran (`withCopyState`). */
  submodules?: SubmoduleBaseline[]
  submoduleTraces?: SubmoduleTraces[]
  uncarried?: UncarriedRepos
  /** By path, "" for the project itself: what the child's own copy held besides its checkout before it ran. */
  parkedStates?: Readonly<Record<string, ParkedState>>
}
/** The other fields are absent for a submodule that is not checked out, cannot be read or is too large to compare. */
export interface SubmoduleBaseline extends SubmoduleState {
  baseline?: RepoBaseline
  /** Commits outside the recorded one that were there before the child. */
  parked?: string[]
  /** `hiddenFiles` before the child. */
  hidden?: string
  uncarried?: UncarriedRepos
}
export async function discoverNestedRepos(repoRoot: string): Promise<string[]> {
  const submodules = await submodulePaths(repoRoot)
  const result: string[] = []
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === ".git" || entry.name === "node_modules") continue
      const full = join(dir, entry.name)
      const rel = relative(repoRoot, full).split(sep).join("/")
      if (submodules.has(rel)) continue
      if (await exists(join(full, ".git"))) result.push(rel)
      else await walk(full)
    }
  }
  await walk(repoRoot)
  return result.sort()
}

export async function captureRepoBaseline(
  repoRoot: string,
  budgetBytes = ISOLATION_BASELINE_MAX_CONTENT_BYTES,
  options: BaselineCaptureOptions = {},
): Promise<RepoBaseline> {
  let remaining = budgetBytes
  const capture = async (args: string[], allowedExitCodes?: number[]): Promise<string> => {
    const { stdout } = await runBaselineRead(
      args,
      {
        cwd: repoRoot,
        allowedExitCodes,
        maxOutputBytes: remaining,
        outputLimitError: () => new IsolationBaselineTooLargeError(repoRoot, undefined, budgetBytes),
      },
      options,
    )
    remaining -= stdout.byteLength
    return stdout.toString()
  }
  const head = await runBaselineRead(
    ["rev-parse", "--verify", "--quiet", "HEAD"],
    { cwd: repoRoot, allowedExitCodes: [0, 1] },
    options,
  )
  const headCommit = head.stdout.toString().trim()
  const diffArgs = ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all"]
  const staged = await capture([...diffArgs, "--cached"])
  const unstaged = await capture(diffArgs)
  const listed = await capture(["ls-files", "--others", "--exclude-standard", "-z"])
  const untrackedFiles: string[] = []
  let contentBytes = budgetBytes - remaining
  for (const file of listed.split("\0").filter(Boolean)) {
    const stat = await lstat(join(repoRoot, file))
    // Git reports an embedded repository as a directory, not its contents.
    if (stat.isDirectory()) continue
    contentBytes += stat.size
    if (contentBytes > budgetBytes) throw new IsolationBaselineTooLargeError(repoRoot, contentBytes, budgetBytes)
    untrackedFiles.push(file)
  }
  const patches: string[] = []
  for (const file of untrackedFiles) {
    patches.push(
      await capture(
        [
          "diff",
          "--no-index",
          "--binary",
          "--no-ext-diff",
          "--no-textconv",
          "--",
          process.platform === "win32" ? "NUL" : "/dev/null",
          file,
        ],
        [0, 1],
      ),
    )
  }
  return { repoRoot, headCommit, staged, unstaged, untrackedFiles, untrackedPatch: patches.join("") }
}

export async function captureBaseline(
  repoRoot: string,
  budgetBytes = ISOLATION_BASELINE_MAX_CONTENT_BYTES,
): Promise<WorktreeBaseline> {
  const root = await captureRepoBaseline(repoRoot, budgetBytes)
  const nested: WorktreeBaseline["nested"] = []
  for (const relativePath of await discoverNestedRepos(repoRoot)) {
    nested.push({ relativePath, baseline: await captureRepoBaseline(join(repoRoot, relativePath), budgetBytes) })
  }
  return { root, nested }
}

/** Records what the copy a child is about to run in holds beside its files, so that its delta can name what it left there. */
export async function withCopyState(baseline: WorktreeBaseline, isolationDir: string): Promise<WorktreeBaseline> {
  const submodules: SubmoduleBaseline[] = []
  for (const state of await captureSubmoduleStates(isolationDir, nestedPaths(baseline))) {
    const dir = join(isolationDir, state.path)
    if (state.state === null || !(await exists(join(dir, ".git")))) {
      submodules.push(state)
      continue
    }
    try {
      const parked = await parkedCommits(dir, state.commit.split(" "))
      submodules.push({
        ...state,
        baseline: await captureRepoBaseline(dir),
        parked,
        hidden: await hiddenFiles(dir),
        uncarried: await captureUncarriedRepos(dir, []),
      })
    } catch (error) {
      if (!(error instanceof IsolationBaselineTooLargeError) && !isUnreadable(error)) throw error
      submodules.push(state)
    }
  }
  const uncarried = await captureUncarriedRepos(isolationDir, nestedPaths(baseline))
  const parkedStates: Record<string, ParkedState> = {}
  for (const path of ["", ...nestedPaths(baseline)])
    parkedStates[path] = await readParkedState(join(isolationDir, path))
  const submoduleTraces = await captureSubmoduleTraces(submodules)
  return { ...baseline, submodules, uncarried, parkedStates, submoduleTraces }
}

export function nestedPaths(baseline: Pick<WorktreeBaseline, "nested">): string[] {
  return baseline.nested.map((nested) => nested.relativePath)
}

/**
 * Drop the nested repositories a fresh clone never received because the parent ignores them. A backend that
 * seeds only tracked and untracked files leaves those out, so the child has no copy to change; kept in the
 * baseline they would fail every delta capture. A missing repository Git does not ignore stays, and still fails.
 */
export async function dropUnclonedIgnoredRepos(
  isolationDir: string,
  baseline: WorktreeBaseline,
): Promise<WorktreeBaseline> {
  const nested: WorktreeBaseline["nested"] = []
  for (const repo of baseline.nested) {
    if (
      (await exists(join(isolationDir, repo.relativePath, ".git"))) ||
      !(await isIgnored(baseline.root.repoRoot, repo.relativePath))
    )
      nested.push(repo)
  }
  return nested.length === baseline.nested.length ? baseline : { ...baseline, nested }
}

async function isIgnored(repoRoot: string, relativePath: string): Promise<boolean> {
  // Without --no-index, a file the parent tracks inside the ignored directory makes Git report it as not ignored.
  const args = ["check-ignore", "-q", "--no-index", "--", relativePath]
  return (await runBaselineRead(args, { cwd: repoRoot, allowedExitCodes: [0, 1] })).code === 0
}
