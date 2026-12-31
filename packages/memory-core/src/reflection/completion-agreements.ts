import type { GitExec } from "../git"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"
import { isAgreementFile } from "../memfs/agreement-paths"
import { literalPathspecRunner, renameSources, type Run } from "./completion-repair"
import { must } from "./link-removals"
import type { ReflectionWorktree } from "./worktree"

// Remove the entire move, including a destination outside system/. A zero delta
// against the launch tree leaves both files to the current parent at merge time.
export function agreementEdits(paths: string[], aliases: ReadonlyMap<string, string>) {
  const edits = new Set(paths.filter(isAgreementFile))
  for (const [to, from] of aliases) {
    if (isAgreementFile(from) || isAgreementFile(to)) {
      edits.add(from)
      edits.add(to)
    }
  }
  return edits
}

// A reflection merge also publishes the child's history. An edit undone by
// a later commit must still be removed from that history.
export async function agreementHistory(run: Run, base: string, tip: string) {
  const names = await must(run, [
    ...STABLE_LOG_OUTPUT,
    "log",
    "-m",
    "--format=",
    "--no-renames",
    "--name-only",
    "-z",
    base + ".." + tip,
    "--",
  ])
  return names.split("\0").filter(isAgreementFile)
}

export async function reflectionAgreementEdits(exec: GitExec, dir: string, base: string, tip: string) {
  const run = literalPathspecRunner(exec, dir)
  const paths = await agreementHistory(run, base, tip)
  if (!paths.length) return new Set<string>()
  return agreementEdits(paths, await renameSources(run, base, tip))
}

// Don't let the child's invalid picture reach a commit hook. Stage first so
// even a filesystem rename to an untracked path is visible to Git.
export async function restoreChildAgreements(tree: ReflectionWorktree) {
  const run = literalPathspecRunner(tree.exec, tree.dir)
  await must(run, ["add", "-A", "--", "."])
  const names = await must(run, ["diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD", "--"])
  const edits = agreementEdits(names.split("\0"), await renameSources(run, "HEAD"))
  if (edits.size) await must(run, ["restore", "--source=HEAD", "--staged", "--worktree", "--", ...edits])
  return edits
}
