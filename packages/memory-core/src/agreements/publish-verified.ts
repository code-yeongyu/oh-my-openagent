import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import type { FactsRecoveryPath } from "../facts/mutation-plan"
import { sameIdentity } from "../facts/recovery-ownership"
import { existsSync, readFile, rename, rm, writeFile } from "../fs/resilient"
import type { GitCommitAuthor, GitMemoryRepo } from "../git"
import { advanceHead, commitTree } from "../git/private-tree"
import { syncJournalDirectory } from "../journal/fsync"
import { stillMatches } from "./publication"
import { ledgerPaths } from "./types"

interface Publication {
  sha: string
  paths: readonly FactsRecoveryPath[]
}

function journal(repo: GitMemoryRepo) {
  return join(repo.dir, ".git", "omo-agreement-publication.json")
}

// A crash can leave the public index at the old value even though the receipt
// is already visible. Repair only the exact surfaces this publication owned.
export async function finishPublication(repo: GitMemoryRepo): Promise<boolean> {
  const file = journal(repo)
  if (!existsSync(file)) return true
  const { sha, paths }: Publication = JSON.parse(await readFile(file, "utf8"))
  const head = await repo.head()
  if (!head || !/^[0-9a-f]{40,64}$/.test(sha)) throw new Error("Invalid agreement publication")
  if (head !== sha) {
    const test = await repo.git.result(["merge-base", "--is-ancestor", sha, head])
    if (test.code === 1) {
      await rm(file)
      return true
    }
    if (test.code !== 0) throw new Error("Cannot verify pending agreement publication")
  }
  await repo.statusAfterSwapRecovery()
  const tree = await repo.lsTreeBlobs(head)
  let matched = true
  for (const { path, pre, post } of paths) {
    const oid = tree.find((entry) => entry.path === path)?.oid
    const index = oid ? { ...post.index, oid } : null
    const worktree = oid
      ? { ...post.worktree, oid: oid === post.index.oid ? post.worktree.oid : oid }
      : { kind: "missing" as const }
    const state = await repo.pathState.capture(path)
    if ((await repo.head()) !== head) return false
    if (!sameIdentity(state.index, index)) {
      if (sameIdentity(state.index, pre.index) || sameIdentity(state.index, post.index)) {
        if (!(await repo.pathState.writeIndexIfIdentity(path, state.index, index))) return false
      } else if (ledgerPaths.includes(path)) {
        throw Object.assign(new Error("Keep staged changes to " + path + ". Commit or unstage them before retrying."), {
          waiting: true,
        })
      }
    }
    if (!sameIdentity(state.worktree, worktree)) {
      if (sameIdentity(state.worktree, pre.worktree) || sameIdentity(state.worktree, post.worktree)) {
        if (!(await repo.pathState.writeWorktreeIfIdentity(path, state.worktree, worktree))) matched = false
      } else if (ledgerPaths.includes(path)) matched = false
    }
  }
  await rm(file)
  await syncJournalDirectory(dirname(file))
  return matched
}

export async function publishVerified(
  repo: GitMemoryRepo,
  parent: string,
  paths: readonly FactsRecoveryPath[],
  message: string,
  author: GitCommitAuthor,
  beforePublish?: () => Promise<void>,
): Promise<{ sha: string; matched: boolean } | undefined> {
  const sha = await commitTree(repo.git, parent, paths, message, author)
  if (!(await stillMatches(repo, paths, "pre")) || (await repo.head()) !== parent) return
  await beforePublish?.()
  const file = journal(repo)
  const temporary = file + "." + randomUUID()
  await writeFile(temporary, JSON.stringify({ sha, paths }), { flag: "wx", flush: true, mode: 0o600 })
  await rename(temporary, file)
  await syncJournalDirectory(dirname(file))
  if (!(await advanceHead(repo.git, sha, parent))) {
    await rm(file)
    return
  }
  const matched = await finishPublication(repo)
  await repo.git.result(["hook", "run", "--ignore-missing", "post-commit"])
  return { sha, matched }
}
