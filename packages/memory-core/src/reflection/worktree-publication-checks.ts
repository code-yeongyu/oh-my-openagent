import { gitOrThrow, optionalRevision, runGit } from "./worktree-integration-git"
import { matches, type PublicationTarget } from "./worktree-publication-files"

async function cleanIndex(tree: PublicationTarget, revision: string) {
  return (await runGit(tree.exec, tree.parent.dir, ["diff", "--cached", "--quiet", revision, "--"])).code === 0
}

// Git diff can ignore missing or modified files marked assume-unchanged or
// skip-worktree. Compare these against the real index even on a clean checkout.
async function verifyHiddenFiles(tree: PublicationTarget) {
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
export async function installed(tree: PublicationTarget, head: string, index = head) {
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
