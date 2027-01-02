import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { existsSync, rm, writeFile } from "../fs/resilient"
import { NO_AUTO_MAINTENANCE } from "../git/no-auto-maintenance"
import { describeDirtyParent } from "../git/porcelain"
import { commitTree } from "../git/private-index"
import { containsParentOperation } from "./completion-agreements"
import { agreementDrop } from "./completion-repair"
import type { ReflectionWorktree } from "./worktree"
import { clearOwnedMerge, holdsExactlyTip, recordStrandedMerge, singleMergeHead } from "./worktree-integration-heal"
import {
  gitOrThrow,
  gitPath,
  isIndexLockFailure,
  retryOnIndexLock,
  type IndexLockRetry,
} from "./worktree-integration-git"
import type { IntegrateValidatedReflectionInput, ReflectionIntegrationResult } from "./worktree-integration"
import { mergeAroundInsertions } from "./worktree-integration-insertions"
import { previewMerge, runCommitMessageHook } from "./worktree-integration-preview"
import { publish } from "./worktree-publication"

type MergeRequest = IntegrateValidatedReflectionInput & { retry: IndexLockRetry; owned: boolean }

// commit-tree does not invoke the parent's commit-msg hook. Keep its veto before publication.
async function checkHook(tree: ReflectionWorktree, message: string, retry: IndexLockRetry) {
  const dir = dirname(tree.commonConfigPath)
  const path = join(dir, "omo-message-" + randomUUID())
  try {
    await writeFile(path, message, { flag: "wx" })
    tree.afterPublicationWrite?.()
    return await retryOnIndexLock(retry, async () => {
      const hook = await runCommitMessageHook(tree, path)
      if (hook.code === 0 && existsSync(join(dir, "index.lock")))
        return { ...hook, code: 1, stderr: "index.lock: File exists" }
      return hook
    })
  } finally {
    await rm(path, { force: true })
    tree.afterPublicationWrite?.()
  }
}

const MAX_LISTED_PATHS = 10

function describeConflict(paths: readonly string[]): string {
  if (paths.length === 0) return "Concurrent edits conflict with reflection"
  const more = paths.length > MAX_LISTED_PATHS ? ` (+${paths.length - MAX_LISTED_PATHS} more)` : ""
  return `Merge conflict in ${paths.slice(0, MAX_LISTED_PATHS).join(", ")}${more}`
}

export async function mergeValidatedTip(
  tree: ReflectionWorktree,
  request: MergeRequest,
): Promise<ReflectionIntegrationResult> {
  const {
    exec,
    parent: { dir },
  } = tree
  const {
    validated: { tipSha, dream },
    owned,
    retry,
    runId,
  } = request
  const mergePath = await gitPath(tree, "MERGE_HEAD")
  const foreignMerge = async () => existsSync(mergePath) && (!owned || (await singleMergeHead(mergePath)) !== tipSha)
  const message = "merge(reflection): " + request.summary + "\n\nOmo-Run: " + runId + "\n"
  const stale = (
    detail: string,
    outcome: "parent_dirty" | "merge_conflict" = "parent_dirty",
  ): ReflectionIntegrationResult => (dream ? { outcome: "no_changes", reason: "outdated_dream" } : { outcome, detail })
  const dirtyParent = async (): Promise<ReflectionIntegrationResult | undefined> => {
    const status = (
      await gitOrThrow(exec, dir, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"])
    ).stdout
    if (status) return { outcome: "parent_dirty", detail: describeDirtyParent(status) }
  }
  const conflict = async (detail: string) =>
    (dream && !owned && (await dirtyParent())) || stale(detail, "merge_conflict")
  for (let attempt = 0; attempt < 3; attempt++) {
    const head = (await gitOrThrow(exec, dir, ["rev-parse", "--verify", "HEAD"])).stdout.trim()
    const preview = await previewMerge(tree, head, tipSha)
    if (preview.code !== 0 && preview.code !== 1) return { outcome: "failed", detail: preview.stderr.trim() }
    let merged = preview.stdout.trim()
    if (preview.code === 1) {
      // A dream judged the notes as they were: a later one starts over instead of being merged around new lines.
      const around = dream ? { conflicts: [] } : await mergeAroundInsertions(tree, head, tipSha)
      if (!("merged" in around)) return conflict(describeConflict(around.conflicts))
      merged = around.merged
    }
    if (head !== tree.baseSha) {
      if (await containsParentOperation(tree, head, tipSha, merged, request.validated.messageTip))
        return { outcome: "failed", reason: "agreement_log_changed", detail: agreementDrop.reason }
      const { isStaleDream } = await import("#memory-completion-links")
      if (await isStaleDream(tree, tipSha, dream, head, merged)) return conflict("Memory changed during reflection")
    }
    const commit = await commitTree(
      async (argv, options) => {
        const result = await exec.run([...NO_AUTO_MAINTENANCE, ...argv], {
          cwd: dir,
          timeoutMs: 30_000,
          stdin: options?.stdin,
        })
        if (result.code !== 0) throw new Error(result.stderr.trim())
        return result.stdout.trim()
      },
      merged,
      [head, tipSha],
      message,
    )
    const hook = await checkHook(tree, message, retry)
    if (hook.code !== 0) {
      if (!dream && isIndexLockFailure(hook.stderr))
        await recordStrandedMerge(tree, { head, tipSha, runId, pending: true })
      return { outcome: "failed", detail: hook.stderr.trim() }
    }
    if (owned) {
      if (!(await holdsExactlyTip(tree, merged))) return stale("Interrupted merge was edited")
    } else {
      const dirty = await dirtyParent()
      if (dirty) return dirty
    }
    const result = (await foreignMerge())
      ? "foreign"
      : await publish(tree, { head, commit }, retry, owned, runId, foreignMerge, request.publicationVeto)
    if (result === "publication_held" || result === "publication_cancelled")
      return { outcome: "no_changes", reason: result }
    if (result === "unsupported")
      return { outcome: "failed", detail: "Memory publication needs hard links on this filesystem." }
    if (result === "foreign")
      return { outcome: "parent_dirty", detail: "Parent repository contains another interrupted merge" }
    if (result === "retry") continue
    if (result === "dirty") return stale("Memory changed during publication")
    if (owned) await clearOwnedMerge(tree, tipSha)
    return { outcome: "merged", integrationSha: result.landed }
  }
  return stale("Memory changed repeatedly during publication")
}
