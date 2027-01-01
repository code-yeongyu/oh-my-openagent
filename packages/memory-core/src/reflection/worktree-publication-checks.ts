import type { ReflectionWorktree } from "./worktree"
import { gitOrThrow, optionalRevision, runGit } from "./worktree-integration-git"
import { matches, type Change } from "./worktree-publication-files"

async function cleanIndex(tree: ReflectionWorktree, revision: string) {
  return (await runGit(tree.exec, tree.parent.dir, ["diff", "--cached", "--quiet", revision, "--"])).code === 0
}

// Git diff can ignore missing or modified files marked assume-unchanged or
// skip-worktree. Compare these against the real index even on a clean checkout.
async function verifyHiddenFiles(tree: ReflectionWorktree) {
  const { stdout } = await gitOrThrow(tree.exec, tree.parent.dir, ["ls-files", "-v", "--stage", "-z"])
  for (const row of stdout.split("\0")) {
    if (!/^[a-zS] /.test(row)) continue
    const path = row.slice(row.indexOf("\t") + 1)
    const id = row.split(" ", 3)[2]
    if (!id || !(await matches(tree, tree.parent.dir, path, id))) return false
  }
  return true
}

// HEAD and the real index do not prove that the checkout reached disk.
export async function installed(tree: ReflectionWorktree, head: string, index = head) {
  const {
    exec,
    parent: { dir },
  } = tree
  return (
    (await cleanIndex(tree, index)) &&
    (await verifyHiddenFiles(tree)) &&
    (await runGit(exec, dir, ["diff", "--quiet", "--"])).code === 0 &&
    !(await gitOrThrow(exec, dir, ["ls-files", "--others", "--exclude-standard", "-z"])).stdout &&
    (await optionalRevision(exec, dir, "HEAD")) === head
  )
}

export async function unchangedElsewhere(
  tree: ReflectionWorktree,
  attempt: { head: string; commit: string; plan: Change[] },
) {
  const {
    exec,
    parent: { dir },
  } = tree
  const { head, commit, plan } = attempt
  if (!(await cleanIndex(tree, head)) && !(await cleanIndex(tree, commit))) return false
  if (!(await verifyHiddenFiles(tree))) return false
  const owned = new Set(plan.map((entry) => entry.path))
  for (const argv of [
    ["diff", "--name-only", "-z", "--"],
    ["ls-files", "--others", "--exclude-standard", "-z"],
  ]) {
    const diff = await gitOrThrow(exec, dir, argv)
    if (diff.stdout.split("\0").some((path) => path && !owned.has(path))) return false
  }
  return (await optionalRevision(exec, dir, "HEAD")) === commit
}
