import { join } from "node:path"
import { GitCommandError, runGit } from "../git/command"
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
  if (change.patch.trim()) await runGit(["apply", "--binary", "--whitespace=nowarn", "-"], { cwd, input: change.patch })
  // The files are already in place, so only the commit and the index move.
  if (moved) await runGit(["reset", "--quiet", "--mixed", change.after], { cwd })
  return true
}

/** The user's own commits, staged changes and branch history must survive the move. */
async function canMove(cwd: string, source: string, change: SubmoduleChange): Promise<boolean> {
  const head = (await runGit(["rev-parse", "HEAD"], { cwd })).stdout.toString().trim()
  if (head !== change.before) return false
  const staged = await runGit(["diff", "--cached", "--quiet", "--ignore-submodules=none"], {
    cwd,
    allowedExitCodes: [0, 1],
  })
  if (staged.code !== 0) return false
  await runGit(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", source, "HEAD"], {
    cwd,
  })
  const branch = await runGit(["symbolic-ref", "--quiet", "HEAD"], { cwd, allowedExitCodes: [0, 1] })
  if (branch.code !== 0) return true
  const forward = await runGit(["merge-base", "--is-ancestor", change.before, change.after], {
    cwd,
    allowedExitCodes: [0, 1],
  })
  return forward.code === 0
}
