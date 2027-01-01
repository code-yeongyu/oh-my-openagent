import { findLinkedRemovals } from "./completion-links"
import type { GitExec } from "../git"
import { findProtectedNotes } from "./completion-protected"
import {
  commitCount,
  readDroppedTrailers as readTrailersAt,
  squashWithoutPaths,
  type DroppedEntry,
} from "./completion-repair"
import { findSecretLikeFailures, type CompletionGitRun } from "./completion-secret-scan"
import { findShrunkNotes } from "./completion-shrink"
import {
  findFrontmatterFailures,
  isConfinedRepoPath,
  listReflectionChangedPaths,
  type CompletionValidation,
} from "./completion-validation"
import type { ReflectionWorktree } from "./worktree"

const MAX_REPAIR_ROUNDS = 3

/**
 * One entry that fails validation must not discard the run's valid entries.
 *
 * This REWRITES the run's branch when an entry is dropped (one commit on the base without
 * the dropped paths), also when a caller only probes eligibility, and also on a later failure: a run that then
 * fails is discarded, so the rewrite is never merged. The squashed commit carries one
 * `Omo-Completion-Dropped` trailer per dropped entry, so validating the same tip again reports them. Each round collects
 * every per-entry failure (secret-like content or name, invalid frontmatter, a protected note, most of a note lost); when there are any,
 * the branch is rewritten without those entries and screened again. Structural refusals (a path
 * escaping the repository, no changed paths) still fail the whole run.
 */
export async function screenEntries(
  exec: GitExec,
  worktree: ReflectionWorktree,
  recordedBase: string,
  startTip: string,
): Promise<CompletionValidation> {
  const dir = worktree.dir
  const run: CompletionGitRun = (argv, stdin) =>
    exec.run(argv, { cwd: dir, timeoutMs: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, stdin })
  const git = async (argv: readonly string[], stdin?: string) => {
    const result = await run(argv, stdin)
    if (result.code !== 0) throw new Error(result.stderr.trim() || "Cannot read reflection tree")
    return result
  }
  const dropped = new Map<string, string>()
  // A retry can start on any repair commit. Its earlier refusals must make this screen strict
  // before checking the remaining proposal against the original launch tree.
  for (const entry of await readTrailersAt(exec, dir, recordedBase, startTip)) dropped.set(entry.path, entry.reason)
  const droppedList = (): { dropped?: DroppedEntry[] } =>
    dropped.size === 0 ? {} : { dropped: [...dropped].map(([path, reason]) => ({ path, reason })) }
  let tipSha = startTip
  for (let round = 0; ; round += 1) {
    if (tipSha === recordedBase) return { status: "no_changes", tipSha, changedPaths: [], ...droppedList() }
    const changedPaths = await listReflectionChangedPaths(exec, dir, recordedBase, tipSha)
    if (changedPaths.length === 0 && dropped.size > 0)
      return { status: "no_changes", tipSha, changedPaths: [], ...droppedList() }
    for (const path of changedPaths) {
      if (!isConfinedRepoPath(worktree.parent.dir, path) || path.split("/").includes(".git")) {
        return { status: "failed", detail: `Changed path escapes the memory repository: ${path}` }
      }
    }
    const secrets = await findSecretLikeFailures(run, recordedBase, tipSha)
    const invalid = await findFrontmatterFailures(exec, dir, recordedBase, tipSha, changedPaths)
    const kept = await findProtectedNotes(git, recordedBase, tipSha, "reflection")
    for (const [path, reason] of kept) invalid.set(path, reason)
    for (const path of changedPaths) {
      const reason = dropped.get(path)
      if (reason !== undefined) invalid.set(path, reason)
    }
    // Checked on the notes that will land: an entry about to be dropped is out of the branch in the next round.
    if (secrets.length === 0 && invalid.size === 0) {
      const losses = await findShrunkNotes(git, recordedBase, tipSha)
      for (const [path, reason] of losses) invalid.set(path, reason)
    }
    const stays = new Set([...dropped.keys(), ...invalid.keys(), ...secrets.map(({ path }) => path)])
    for (const [path, reason] of await findLinkedRemovals(exec, dir, recordedBase, tipSha, stays)) {
      if (!invalid.has(path)) invalid.set(path, reason)
    }
    if (secrets.length === 0 && invalid.size === 0 && changedPaths.length === 0) {
      return { status: "failed", detail: "Reflection commits contain no changed paths" }
    }
    if (secrets.length === 0 && invalid.size === 0) {
      return { status: "valid", tipSha, changedPaths, ...droppedList() }
    }
    if (round >= MAX_REPAIR_ROUNDS) {
      return {
        status: "failed",
        detail: secrets[0]?.detail ?? [...invalid.values()][0] ?? "completion validation failed",
      }
    }
    // A secret in an earlier commit may be gone from the tip, so a multi-commit branch is first
    // squashed with only the tip-level failures removed; the squashed commit is then
    // scanned and whatever still fails is a real entry to drop.
    const multiCommit = (await commitCount(exec, dir, recordedBase, tipSha)) > 1
    const now = new Map<string, string>(invalid)
    if (!multiCommit) for (const { path, detail } of secrets) now.set(path, detail)
    for (const [path, reason] of now) if (!dropped.has(path)) dropped.set(path, reason)
    tipSha = await squashWithoutPaths(exec, dir, recordedBase, tipSha, new Set(now.keys()), droppedList().dropped ?? [])
  }
}
