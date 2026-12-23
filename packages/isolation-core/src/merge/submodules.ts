import { join } from "node:path"
import { exists, GitCommandError, runGit } from "../git/command"
import type { SubmoduleChange } from "../git/delta"
import { nestedPath } from "./shared"

/**
 * Brings a child's submodule changes into the parent's submodules, uncommitted like the rest of a patch, and returns
 * the ones that did not fit. Commits the child made come along: the submodule then stands on the child's commit, and
 * the parent repository shows a moved submodule.
 */
export async function applySubmoduleChanges(
  repoRoot: string,
  isolationDir: string,
  changes: readonly SubmoduleChange[],
): Promise<string[]> {
  const refused: string[] = []
  for (const change of changes) {
    try {
      const target = await nestedPath(repoRoot, change.path)
      if (!(await applySubmoduleChange(target, join(isolationDir, change.path), change))) refused.push(change.path)
    } catch (error) {
      if (!(error instanceof GitCommandError)) throw error
      refused.push(change.path)
    }
  }
  return refused
}

async function applySubmoduleChange(cwd: string, source: string, change: SubmoduleChange): Promise<boolean> {
  const moved = change.after !== change.before
  if (moved && !(await canMove(cwd, source, change))) return false
  const apply = async (...options: string[]): Promise<void> => {
    if (!change.patch.trim()) return
    await runGit(["apply", ...options, "--binary", "--whitespace=nowarn", "-"], { cwd, input: change.patch })
  }
  // Nothing is written before both steps are known to fit, so a refusal leaves the submodule as it was.
  await apply("--check")
  if (!moved) {
    await apply()
    return true
  }
  // This moves the commit and the index and leaves the files, which the patch then brings along.
  await runGit(["reset", "--quiet", "--mixed", change.after], { cwd })
  try {
    await apply()
  } catch (error) {
    await runGit(["reset", "--quiet", "--mixed", change.before], { cwd })
    throw error
  }
  return true
}

/** What git leaves in its directory while the user is in the middle of one of these. */
const UNFINISHED = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"]

/** The user's own commits, staged changes and branch history must survive the move. */
async function canMove(cwd: string, source: string, change: SubmoduleChange): Promise<boolean> {
  const head = (await runGit(["rev-parse", "HEAD"], { cwd })).stdout.toString().trim()
  if (head !== change.before) return false
  const staged = await runGit(["diff", "--cached", "--quiet", "--ignore-submodules=none"], {
    cwd,
    allowedExitCodes: [0, 1],
  })
  if (staged.code !== 0) return false
  const gitDir = (await runGit(["rev-parse", "--absolute-git-dir"], { cwd })).stdout.toString().trim()
  for (const name of UNFINISHED) if (await exists(join(gitDir, name))) return false
  await runGit(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", source, "HEAD"], {
    cwd,
  })
  const forward = await runGit(["merge-base", "--is-ancestor", change.before, change.after], {
    cwd,
    allowedExitCodes: [0, 1],
  })
  if (forward.code === 0) return true
  // Going back or sideways never rewrites a branch, and on a detached HEAD some ref has to keep the user's commit.
  const branch = await runGit(["symbolic-ref", "--quiet", "HEAD"], { cwd, allowedExitCodes: [0, 1] })
  if (branch.code === 0) return false
  const holders = await runGit(["for-each-ref", "--count=1", "--contains", change.before], { cwd })
  return holders.stdout.length > 0
}
