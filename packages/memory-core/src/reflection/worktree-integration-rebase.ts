import { NO_AUTO_MAINTENANCE } from "../git/no-auto-maintenance"
import { validateCompletion } from "./completion-validation"
import type { ReflectionWorktree } from "./worktree"
import { gitOrThrow, runGit } from "./worktree-integration-git"

export const BASE_REPLACED_REASON = "base_replaced"

type RebasedReflection =
  | { readonly status: "rebased"; readonly worktree: ReflectionWorktree; readonly tipSha: string }
  | { readonly status: "dropped"; readonly detail: string }

/**
 * The parent's history was replaced after the run reserved its base (a history-replacing import such as a
 * snapshot export), so the run's base is no longer an ancestor of HEAD. Merging the run's tip would either be
 * refused as unrelated or graft the replaced history back in, so the run's own commits are replayed onto the
 * current HEAD in its worktree and validated again there. A replay that conflicts, becomes empty or fails
 * validation drops the run: its changes were made against a base that no longer exists.
 */
export async function rebaseOntoReplacedBase(worktree: ReflectionWorktree, tipSha: string): Promise<RebasedReflection> {
  const { exec } = worktree
  const parentHead = (await gitOrThrow(exec, worktree.parent.dir, ["rev-parse", "--verify", "HEAD"])).stdout.trim()
  const moved = `the run's base ${worktree.baseSha} is no longer in the parent's history (HEAD ${parentHead})`
  const rebase = await runGit(exec, worktree.dir, [
    ...NO_AUTO_MAINTENANCE,
    "rebase",
    "--no-autostash",
    "--onto",
    parentHead,
    worktree.baseSha,
    tipSha,
  ])
  if (rebase.code !== 0) {
    await runGit(exec, worktree.dir, ["rebase", "--abort"])
    return { status: "dropped", detail: `${moved}; its changes no longer apply there` }
  }
  const rebased = { ...worktree, baseSha: parentHead }
  const validation = await validateCompletion(rebased, parentHead, exec)
  if (validation.status === "no_changes") {
    return { status: "dropped", detail: `${moved}; its changes are already there` }
  }
  if (validation.status !== "valid") {
    return { status: "dropped", detail: `${moved}; replayed there it fails validation: ${validation.detail}` }
  }
  return { status: "rebased", worktree: rebased, tipSha: validation.tipSha }
}
