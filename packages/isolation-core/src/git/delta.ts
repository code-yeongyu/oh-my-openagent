import { join, posix } from "node:path"
import { captureRepoBaseline, nestedPaths, type RepoBaseline, type WorktreeBaseline } from "./baseline"
import { nestedPath } from "../merge/shared"
import { exists, runGit } from "./command"
import { captureSubmoduleStates, changedSubmodules } from "./submodules"
import { writeSyntheticTree } from "./synthetic-tree"

export interface DeltaPatchResult {
  rootPatch: string
  nestedPatches: { relativePath: string; patch: string }[]
  /** Submodules the child changed and repositories it made. No patch carries them, so the caller keeps the copy. */
  omittedSubmodules: string[]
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
async function ownRepos(isolationDir: string, baseline: WorktreeBaseline): Promise<string[]> {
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
  const submodules = await captureSubmoduleStates(isolationDir, nestedPaths(baseline))
  const omitted = [
    ...changedSubmodules(baseline.submodules ?? [], submodules),
    ...(await ownRepos(isolationDir, baseline)),
  ]
  return { rootPatch, nestedPatches, omittedSubmodules: [...new Set(omitted)].sort() }
}
