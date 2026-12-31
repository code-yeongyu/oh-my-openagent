import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import type { FactsRecoveryPath } from "../facts/mutation-plan"
import { sameIdentity } from "../facts/recovery-ownership"
import { existsSync, readFile, rename, rm, writeFile } from "../fs/resilient"
import type { GitCommitAuthor, GitMemoryRepo } from "../git"
import { advanceHead, commitTree } from "../git/private-tree"
import { syncJournalDirectory } from "../journal/fsync"
import { repairPaths } from "./repair-publication"
import { stillMatches } from "./publication"
import { ledgerPaths } from "./types"

interface Publication {
  sha: string
  previous?: Publication
  paths: readonly FactsRecoveryPath[]
}

function journal(repo: GitMemoryRepo) {
  return join(repo.dir, ".git", "omo-agreement-publication.json")
}

// A crash can leave the public index at the old value even though the receipt
// is already visible. Repair only the exact surfaces this publication owned.
export async function finishPublication(repo: GitMemoryRepo): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await finishAttempt(repo)) return true
  }
  throw Object.assign(new Error("Memory files changed during publication recovery"), { waiting: true })
}

async function finishAttempt(repo: GitMemoryRepo): Promise<boolean> {
  const file = journal(repo)
  if (!existsSync(file)) return true
  const { sha, paths, previous }: Publication = JSON.parse(await readFile(file, "utf8"))
  const head = await repo.head()
  if (!head || !/^[0-9a-f]{40,64}$/.test(sha)) throw new Error("Invalid agreement publication")
  if (head !== sha) {
    const test = await repo.git.result(["merge-base", "--is-ancestor", sha, head])
    if (test.code === 1) {
      if (previous) {
        await savePublication(file, previous)
        return false
      }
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
  if (head !== sha || !matched) {
    const repair = await repairPaths(repo, head, paths)
    if (
      repair.some(
        (entry) =>
          entry.post.index.oid !== tree.find((item) => item.path === entry.path)?.oid ||
          (!matched && !sameIdentity(entry.pre.worktree, entry.post.worktree)),
      )
    ) {
      await publishVerified(
        repo,
        head,
        repair,
        "Recover interrupted memory publication\n\nOmo-Writer: recovery",
        { agentId: repo.agentId, authorName: "Memory recovery" },
        undefined,
        { sha, paths },
      )
      return false
    }
  }
  if ((await repo.head()) !== head) return false
  await rm(file)
  await syncJournalDirectory(dirname(file))
  return true
}

export async function settlePublication(repo: GitMemoryRepo) {
  await repo.prepareWrite()
  await finishPublication(repo)
}

async function savePublication(file: string, value: Publication) {
  const temporary = file + "." + randomUUID()
  await writeFile(temporary, JSON.stringify(value), { flag: "wx", flush: true, mode: 0o600 })
  await rename(temporary, file)
  await syncJournalDirectory(dirname(file))
}

export async function publishVerified(
  repo: GitMemoryRepo,
  parent: string,
  paths: readonly FactsRecoveryPath[],
  message: string,
  author: GitCommitAuthor,
  beforePublish?: (sha: string) => Promise<void>,
  previous?: Publication,
): Promise<string | undefined> {
  const sha = await commitTree(repo.git, parent, paths, message, author)
  if (!(await stillMatches(repo, paths, "pre")) || (await repo.head()) !== parent) return
  await beforePublish?.(sha)
  const file = journal(repo)
  await savePublication(file, { sha, paths, ...(previous && { previous }) })
  // Before this compare-and-swap, a changed input invalidates the decision.
  if (!(await advanceHead(repo.git, sha, parent, () => stillMatches(repo, paths, "pre")))) {
    if (previous) await savePublication(file, previous)
    else await rm(file)
    return
  }
  // HEAD now owns the exact operation set. From here on we recover it by union.
  // The outer settlement loop finishes its own repair on the next attempt.
  if (!previous) await finishPublication(repo)
  await repo.git.result(["hook", "run", "--ignore-missing", "post-commit"])
  return sha
}
