import { writeFileSync } from "../fs/resilient"

import { GitMemoryRepo } from "../git"
import { createNodeGitExec, type GitExec } from "../git/exec"
import type { GitWorktreeIdentity } from "../git/path-state"
import { planFactsMutation } from "../facts/mutation-plan"
import { applyFactsRecovery } from "../facts/recovery"
import type { FactsBatch } from "../facts/extraction"

// Subprocess fixture for omo #17563: a facts writer that SIGKILLs itself inside
// GitPathStateStore.writeWorktreeIfIdentity, after moveWorktreeFile renamed the target to its
// `.omo-moved-<pid>-<uuid>` name and before the follow-up write or restore. The first worktree
// hash after the swap is armed is captureMovedWorktree, so the rename has already happened.
// "forward" dies in applyPostState's swap; "rollback" fails the commit and dies in rollback()'s.
// The stored recovery envelope goes to the given path first, as the facts runner's ledger would.

const [repoPath, variant, recoveryPath, batchJson] = process.argv.slice(2)
if (
  repoPath === undefined ||
  (variant !== "forward" && variant !== "rollback") ||
  recoveryPath === undefined ||
  batchJson === undefined
) {
  throw new Error("missing facts swap kill child arguments")
}

let armed = false
const real = createNodeGitExec()
const exec: GitExec = {
  run(argv, options) {
    if (armed && argv[0] === "hash-object" && argv.includes("--no-filters")) process.kill(process.pid, "SIGKILL")
    return real.run(argv, options)
  },
}
const author = { agentId: "facts-swap-kill-child", authorName: "Facts Swap Kill Child" }
const repo = new GitMemoryRepo({ dir: repoPath, agentId: author.agentId, exec })
const batch = JSON.parse(batchJson) as FactsBatch
const recovery = await planFactsMutation(repo, batch, undefined)
writeFileSync(recoveryPath, JSON.stringify(recovery))

let rollingBack = false
if (variant === "rollback") {
  repo.commitPrepared = async () => {
    rollingBack = true
    throw new Error("injected commit failure")
  }
}
const write = repo.pathState.writeWorktreeIfIdentity.bind(repo.pathState)
repo.pathState.writeWorktreeIfIdentity = async (
  path: string,
  expected: GitWorktreeIdentity,
  next: GitWorktreeIdentity,
) => {
  if (expected.kind === "file" && (variant === "forward" || rollingBack)) armed = true
  return write(path, expected, next)
}
await applyFactsRecovery(repo, recovery, batch.records.length, author)
throw new Error("facts swap kill child survived its own kill switch")
