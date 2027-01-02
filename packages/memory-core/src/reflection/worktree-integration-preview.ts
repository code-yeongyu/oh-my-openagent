import { runCommitHook } from "../git/commit-hook"
import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { NO_AUTO_MAINTENANCE } from "../git/no-auto-maintenance"
import { gitArgs } from "../git/repo-arguments"
import type { ReflectionWorktree } from "./worktree"
import { gitOrThrow, runGit } from "./worktree-integration-git"

export async function previewMerge(tree: ReflectionWorktree, head: string, tip: string) {
  const {
    exec,
    parent: { dir },
  } = tree
  const preview = (other: string) => runGit(exec, dir, ["merge-tree", "--write-tree", head, other])
  const result = await preview(tip)
  if (result.code === 0 || result.code === 1 || (await preview(head)).code === 0) return result

  // A detached sibling with its own epoch is reclaimable by the orphan sweep after a stop.
  const scratch = join(dirname(tree.dir), Date.now() + "-preview-" + randomUUID())
  const flags = gitArgs(...NO_AUTO_MAINTENANCE, "-c", "core.hooksPath=/dev/null")
  await gitOrThrow(exec, dir, [...flags, "worktree", "add", "--detach", scratch, head])
  try {
    const merge = await runGit(exec, scratch, [
      ...flags,
      "-c",
      "rerere.enabled=false",
      "merge",
      "--no-ff",
      "--no-commit",
      tip,
    ])
    if (merge.code === 0) return await gitOrThrow(exec, scratch, ["write-tree"])
    if (merge.code === 1 && !(await gitOrThrow(exec, scratch, ["ls-files", "--unmerged"])).stdout)
      throw new Error(merge.stderr.trim() || "Could not preview the merge")
    return merge
  } finally {
    await gitOrThrow(exec, dir, [...flags, "worktree", "remove", "--force", scratch])
  }
}

export async function runCommitMessageHook(tree: ReflectionWorktree, path: string) {
  const run = (args: string[]) => runGit(tree.exec, tree.parent.dir, args)
  return runCommitHook(run, "commit-msg", path)
}
