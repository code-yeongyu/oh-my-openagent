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
 *
 * The replacement may be the owner deliberately removing memory, so a run that touched a path the new history
 * removed or changed is dropped before any replay (see `pathsGoneFromNewHistory`); nothing is auto-resolved.
 */
export async function rebaseOntoReplacedBase(
  worktree: ReflectionWorktree,
  tipSha: string,
  enabled: boolean,
): Promise<RebasedReflection> {
  const { exec } = worktree
  const parentHead = (await gitOrThrow(exec, worktree.parent.dir, ["rev-parse", "--verify", "HEAD"])).stdout.trim()
  const moved = `the run's base ${worktree.baseSha} is no longer in the parent's history (HEAD ${parentHead})`
  if (!enabled) return { status: "dropped", detail: `${moved}; re-applying a run on a replaced history is turned off` }
  const gone = await pathsGoneFromNewHistory(worktree, tipSha, parentHead)
  if (gone.length > 0) {
    return {
      status: "dropped",
      detail: `${moved}; paths it touched were removed or changed in the replaced history: ${gone.join(", ")}`,
    }
  }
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

/**
 * Paths the run edited, deleted or renamed away from whose base version the new history no longer holds:
 * an edit of a removed note (modify/delete), a deletion of a note the new history changed (delete/modify), or
 * a rename out of a removed note (its content would come back under the new name).
 */
async function pathsGoneFromNewHistory(worktree: ReflectionWorktree, tipSha: string, parentHead: string) {
  const { exec, dir } = worktree
  const diff = await gitOrThrow(exec, dir, ["diff", "--name-status", "-M", "-z", worktree.baseSha, tipSha])
  const fields = diff.stdout.split("\0")
  const touched: { readonly status: string; readonly path: string }[] = []
  for (let index = 0; index < fields.length;) {
    const status = fields[index] ?? ""
    if (status === "") break
    touched.push({ status: status.charAt(0), path: fields[index + 1] ?? "" })
    index += status.startsWith("R") || status.startsWith("C") ? 3 : 2
  }
  const checked = touched.filter((entry) => entry.status === "M" || entry.status === "D" || entry.status === "R")
  if (checked.length === 0) return []
  const paths = checked.map((entry) => entry.path)
  const before = await blobs(worktree, worktree.baseSha, paths)
  const after = await blobs(worktree, parentHead, paths)
  return checked
    .filter(({ status, path }) =>
      status === "D" ? after.has(path) && after.get(path) !== before.get(path) : !after.has(path),
    )
    .map((entry) => entry.path)
}

async function blobs(worktree: ReflectionWorktree, commit: string, paths: readonly string[]) {
  const listed = await gitOrThrow(worktree.exec, worktree.dir, ["ls-tree", "-z", commit, "--", ...paths])
  const found = new Map<string, string>()
  for (const line of listed.stdout.split("\0")) {
    const match = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line)
    if (match?.[1] !== undefined && match[2] !== undefined) found.set(match[2], match[1])
  }
  return found
}
