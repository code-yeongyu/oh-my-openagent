import { join, posix } from "node:path"
import {
  captureRepoBaseline,
  IsolationBaselineTooLargeError,
  nestedPaths,
  type RepoBaseline,
  type SubmoduleBaseline,
  type WorktreeBaseline,
} from "./baseline"
import { nestedPath } from "../merge/shared"
import { exists, runGit } from "./command"
import {
  captureSubmoduleStates,
  changedSubmodules,
  isUnreadable,
  parkedCommits,
  type SubmoduleState,
  hiddenFiles,
} from "./submodules"
import { leftTraces } from "./submodule-traces"
import { writeSyntheticTree } from "./synthetic-tree"

export interface DeltaPatchResult {
  rootPatch: string
  nestedPatches: { relativePath: string; patch: string }[]
  submoduleChanges: SubmoduleChange[]
  /**
   * Submodules the child changed in a way that cannot be carried back, and repositories it made. The caller keeps the
   * child's copy for them.
   */
  omittedSubmodules: string[]
}
/** `patch` leads from the child's start to its end, commits included; `before` and `after` are the checked-out commits. */
export interface SubmoduleChange {
  path: string
  patch: string
  before: string
  after: string
}
async function diffTrees(repoRoot: string, base: string, head: string): Promise<string> {
  return (
    await runGit(
      ["diff-tree", "--no-commit-id", "-r", "-p", "--binary", "--no-ext-diff", "--no-textconv", base, head],
      { cwd: repoRoot },
    )
  ).stdout.toString()
}
async function captureRepoDeltaPatch(repoDir: string, baseline: RepoBaseline): Promise<string> {
  const current = await captureRepoBaseline(repoDir)
  let committedPatch = ""
  if (current.headCommit && current.headCommit !== baseline.headCommit) {
    const base = baseline.headCommit || (await writeSyntheticTree(repoDir, "", []))
    committedPatch = await diffTrees(repoDir, base, current.headCommit)
  }
  // Render in the source object database: a copied child's new commits need not exist there.
  const baselineTree = await writeSyntheticTree(baseline.repoRoot, baseline.headCommit, [
    baseline.staged,
    baseline.unstaged,
    baseline.untrackedPatch,
  ])
  const currentTree = await writeSyntheticTree(baseline.repoRoot, baseline.headCommit, [
    committedPatch,
    current.staged,
    current.unstaged,
    current.untrackedPatch,
  ])
  return diffTrees(baseline.repoRoot, baselineTree, currentTree)
}
/**
 * Repositories the child made itself. Git lists each as one untracked directory, so no patch carries them. Those in
 * node_modules are left out, as they are when a baseline is taken.
 */
async function ownRepos(isolationDir: string, baseline: Pick<WorktreeBaseline, "nested">): Promise<string[]> {
  const known = nestedPaths(baseline)
  const found: string[] = []
  for (const repo of ["", ...known]) {
    const { stdout } = await runGit(["ls-files", "--others", "--exclude-standard", "-z"], {
      cwd: join(isolationDir, repo),
    })
    for (const entry of stdout.toString().split("\0")) {
      const path = posix.join(repo, entry.replace(/\/$/, ""))
      if (entry.endsWith("/") && !known.includes(path) && !path.split("/").includes("node_modules")) found.push(path)
    }
  }
  return found
}
export async function captureDeltaPatch(isolationDir: string, baseline: WorktreeBaseline): Promise<DeltaPatchResult> {
  const rootPatch = await captureRepoDeltaPatch(isolationDir, baseline.root)
  const nestedPatches: DeltaPatchResult["nestedPatches"] = []
  for (const { relativePath, baseline: nested } of baseline.nested) {
    // The baseline's repository path is a mutation target (synthetic trees write
    // into its object database), so it must still canonically sit under the root.
    await nestedPath(baseline.root.repoRoot, relativePath)
    const dir = join(isolationDir, relativePath)
    if (!(await exists(join(dir, ".git")))) {
      // A baseline-listed repository absent from the isolation means the isolated
      // tree is incomplete; silently treating it as an empty delta would drop work.
      throw new Error(`baseline nested repository missing from isolation: ${relativePath}`)
    }
    const patch = await captureRepoDeltaPatch(dir, nested)
    if (patch.trim()) nestedPatches.push({ relativePath, patch })
  }
  return { rootPatch, nestedPatches, ...(await captureSubmoduleChanges(isolationDir, baseline)) }
}

async function captureSubmoduleChanges(
  isolationDir: string,
  baseline: WorktreeBaseline,
): Promise<Pick<DeltaPatchResult, "submoduleChanges" | "omittedSubmodules">> {
  const before = baseline.submodules ?? []
  const after = await captureSubmoduleStates(isolationDir, nestedPaths(baseline))
  const submoduleChanges: SubmoduleChange[] = []
  const omittedSubmodules: string[] = []
  for (const path of changedSubmodules(before, after)) {
    const start = before.find((submodule) => submodule.path === path)
    const end = after.findLast((submodule) => submodule.path === path)
    const captured =
      start === undefined || end === undefined ? undefined : await captureSubmodule(isolationDir, start, end)
    if (captured?.change !== undefined) submoduleChanges.push(captured.change)
    if (captured?.complete !== true) omittedSubmodules.push(path)
  }
  if (baseline.submoduleTraces !== undefined) {
    for (const submodule of after) {
      if (omittedSubmodules.includes(submodule.path)) continue
      try {
        if (!(await leftTraces(submodule, baseline.submoduleTraces))) continue
      } catch (error) {
        if (!isUnreadable(error)) throw error
      }
      omittedSubmodules.push(submodule.path)
    }
  }
  omittedSubmodules.push(...(await ownRepos(isolationDir, baseline)))
  return { submoduleChanges, omittedSubmodules: [...new Set(omittedSubmodules)].sort() }
}

/** What the child has checked out comes back. `complete` is false when it also left work that is not checked out. */
async function captureSubmodule(
  isolationDir: string,
  start: SubmoduleBaseline,
  end: SubmoduleState,
): Promise<{ change?: SubmoduleChange; complete: boolean } | undefined> {
  const dir = join(isolationDir, end.path)
  if (start.baseline === undefined || end.state === null || !(await exists(join(dir, ".git")))) return undefined
  try {
    const after = (await runGit(["rev-parse", "HEAD"], { cwd: dir })).stdout.toString().trim()
    // The checked-out commit is what comes back. A recorded commit that names a third one would be lost.
    if (end.commit !== start.commit && end.commit !== after) return undefined
    const known = new Set(start.parked)
    const parked = await parkedCommits(dir, [...start.commit.split(" "), start.baseline.headCommit, after])
    const patch = await captureRepoDeltaPatch(dir, { ...start.baseline, repoRoot: dir })
    const before = start.baseline.headCommit
    const complete =
      parked.every((commit) => known.has(commit)) &&
      (await hiddenFiles(dir)) === start.hidden &&
      (await ownRepos(dir, { nested: [] })).length === 0
    return patch.trim() || after !== before
      ? { change: { path: end.path, patch, before, after }, complete }
      : { complete }
  } catch (error) {
    if (!(error instanceof IsolationBaselineTooLargeError) && !isUnreadable(error)) throw error
    return undefined
  }
}
