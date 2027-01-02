import { runCommitHook } from "./commit-hook"
import { randomUUID } from "node:crypto"
import { gitPath } from "./git-dir"
import { existsSync, rm, writeFile } from "../fs/resilient"
import type { GitIndexIdentity } from "./path-state"
import { authorFlags, commandError } from "./repo-arguments"
import type { GitCommand } from "./repo-git-command"
import { withStrandedGitLockRecovery } from "./repo-lock-sweep"
import { assertNoSecretLikeStaging } from "./repo-secret-staging"
import type { GitCommitAuthor } from "./repo-types"

type Entry = { path: string; post: { index: GitIndexIdentity } }

// Only the verified object ids enter this tree. The user's index stays separate
// even while the repository's normal secret and provenance checks are running.
export async function commitTree(
  git: GitCommand,
  parent: string,
  paths: readonly Entry[],
  message: string,
  author: GitCommitAuthor,
) {
  const indexFile = gitPath(git.dir, "omo-private-" + randomUUID())
  const messageFile = indexFile + ".msg"
  const run = (argv: string[]) => git.run(argv, undefined, undefined, { indexFile })
  const result = (argv: readonly string[], stdin?: string) =>
    git.result(argv, stdin, undefined, undefined, { indexFile })
  try {
    await run(["read-tree", parent])
    const records = paths.map(({ path, post: { index } }) => {
      if (!/^100(644|755)$/.test(index.mode) || !/^[a-f0-9]+$/.test(index.oid) || path.includes("\0"))
        throw new TypeError("Invalid private tree entry")
      return index.mode + " " + index.oid + "\t" + path + "\0"
    })
    const args = ["update-index", "-z", "--index-info"]
    const staged = await result(args, records.join(""))
    if (staged.code) throw commandError(args, staged)
    const tree = (await run(["write-tree"])).stdout.trim()
    await assertNoSecretLikeStaging(
      paths.map((entry) => entry.path),
      result,
    )
    await writeFile(messageFile, message + "\n", { mode: 0o600, flag: "wx" })
    const pre = await runCommitHook(result, "pre-commit")
    if (pre.code) throw commandError(["hook", "run", "pre-commit"], pre)
    const check = await runCommitHook(result, "commit-msg", messageFile)
    if (check.code) throw commandError(["hook", "run", "commit-msg"], check)
    return (await run([...authorFlags(author), "commit-tree", tree, "-p", parent, "-m", message])).stdout.trim()
  } finally {
    await rm(indexFile, { force: true })
    await rm(messageFile, { force: true })
  }
}

export async function advanceHead(git: GitCommand, sha: string, parent: string, verify: () => Promise<boolean>) {
  const moved = new Error("Publication inputs changed")
  const beforeSpawn = async () => {
    if (!(await verify())) throw moved
  }
  const lock = gitPath(git.dir, "index.lock")
  await withStrandedGitLockRecovery(git.dir, async () => {
    if (existsSync(lock)) throw new Error("Unable to create '" + lock + "'")
  })
  try {
    await withStrandedGitLockRecovery(git.dir, () =>
      git.run(["update-ref", "HEAD", sha, parent], undefined, undefined, { beforeSpawn }),
    )
    return true
  } catch (error) {
    if (error === moved) return false
    const current = (await git.run(["rev-parse", "HEAD"])).stdout.trim()
    if (current === sha) return true
    if (current !== parent) {
      const ancestor = await git.result(["merge-base", "--is-ancestor", sha, current])
      if (ancestor.code === 0) return true
      if (ancestor.code === 1) return false
    }
    throw error
  }
}
