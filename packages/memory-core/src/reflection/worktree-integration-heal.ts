import { dirname, join, resolve } from "node:path"
import { existsSync, readFile, rm, writeFile } from "../fs/resilient"
import { readEntries } from "./completion-dream-index"
import { parseReservationRunLedger } from "./run-ledger"
import { installed } from "./worktree-publication-checks"
import { changes, matches } from "./worktree-publication-files"
import { mergeValidatedTip } from "./worktree-integration-merge"
import type { ReflectionWorktree } from "./worktree"
import type { IntegrateValidatedReflectionInput, WriterLock } from "./worktree-integration"
import { gitOrThrow, isAncestor, optionalRevision, runGit, type IndexLockRetry } from "./worktree-integration-git"

// A reflection merge whose index could not be put back (index.lock held through every retry) leaves
// the validated tip staged in the parent (omo #11993). It records that tip here, inside .git, and
// we finish legacy residue only when it is intact. New attempts interrupted by an index lock
// leave the real index alone and retry publication only against the recorded HEAD.

const STRANDED_MERGE = "omo-stranded-reflection-merge.json"

interface StrandedReflectionMerge {
  readonly pending?: boolean
  readonly head: string
  readonly tipSha: string
  readonly runId: string
}

async function gitPath(tree: ReflectionWorktree, name: string) {
  const dir = tree.parent.dir
  const result = await gitOrThrow(tree.exec, dir, ["rev-parse", "--git-path", name])
  return resolve(dir, result.stdout.replace(/\r?\n$/, ""))
}

export async function recordStrandedMerge(
  worktree: ReflectionWorktree,
  stranded: StrandedReflectionMerge,
): Promise<void> {
  await writeFile(await gitPath(worktree, STRANDED_MERGE), JSON.stringify(stranded), "utf8")
}

function parseStranded(raw: string): StrandedReflectionMerge | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (typeof value !== "object" || value === null) return null
    const { head, tipSha, runId } = value as Record<string, unknown>
    if (typeof head !== "string" || typeof tipSha !== "string" || typeof runId !== "string") return null
    const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
    if (!sha.test(head) || !sha.test(tipSha)) return null
    return { head, tipSha, runId, pending: "pending" in value && value.pending === true }
  } catch {
    return null
  }
}

export async function holdsExactlyTip(worktree: ReflectionWorktree, tipSha: string): Promise<boolean> {
  const { exec } = worktree
  const dir = worktree.parent.dir
  const indexIsTip = await runGit(exec, dir, ["diff", "--cached", "--quiet", tipSha, "--"])
  if (indexIsTip.code !== 0) return false
  const treeIsIndex = await runGit(exec, dir, ["diff", "--quiet", "--"])
  if (treeIsIndex.code !== 0) return false
  const untracked = await runGit(exec, dir, ["ls-files", "--others", "--exclude-standard", "-z"])
  return untracked.code === 0 && untracked.stdout === ""
}

async function reflectionOwner(tree: ReflectionWorktree, runId: string, tip: string) {
  if (!/^[a-zA-Z0-9._-]+$/.test(runId) || runId === "." || runId === "..") return false
  try {
    const file = join(dirname(dirname(tree.dir)), "reflection", "runs", runId, "ledger.json")
    const ledger = parseReservationRunLedger(JSON.parse(await readFile(file, "utf8")))
    return (
      ledger.runId === runId &&
      ledger.kind === "reflection" &&
      (ledger.validatedTipSha === undefined || ledger.validatedTipSha === tip)
    )
  } catch {
    return false
  }
}

// Batch mode reports a pruned object on stdout. A failed Git command never proves absence.
async function missingTip(tree: ReflectionWorktree, tip: string) {
  const result = await tree.exec.run(["cat-file", "--batch-check=%(objecttype)"], {
    cwd: tree.parent.dir,
    timeoutMs: 30_000,
    stdin: tip + "\n",
  })
  if (result.code !== 0 || result.stderr) throw new Error("Cannot verify interrupted merge tip")
  return result.stdout.trim() === tip + " missing"
}

async function settled(tree: ReflectionWorktree, marker: StrandedReflectionMerge | null, head: string) {
  const dir = tree.parent.dir
  const git = async (args: readonly string[]) => (await gitOrThrow(tree.exec, dir, args)).stdout
  if (!marker || (await missingTip(tree, marker.tipSha))) {
    return !(await git(["ls-files", "--unmerged", "-z"])) && (await installed(tree, head))
  }
  const ancestor = await runGit(tree.exec, dir, ["merge-base", "--is-ancestor", marker.tipSha, head])
  if (ancestor.code === 0) return true
  if (ancestor.code !== 1) throw new Error("Cannot verify interrupted merge ancestry")
  // Compare actual files too. Git can hide edits marked assume-unchanged and additions now untracked.
  const paths = (await changes(tree, marker.head, marker.tipSha)).map((entry) => entry.path)
  const flags = ["--no-optional-locks", "--literal-pathspecs"]
  if (paths.length && (await git([...flags, "status", "--porcelain", "--", ...paths]))) return false
  const entries = await readEntries(git, head)
  for (const path of paths) if (!(await matches(tree, dir, path, entries.get(path)?.split(" ")[1]))) return false
  return (await optionalRevision(tree.exec, dir, "HEAD")) === head
}

// A recovering dream checks before revalidation replaces the old tip. Take the lock only for actual residue.
export async function healStrandedMerge(
  worktree: ReflectionWorktree,
  input: Pick<IntegrateValidatedReflectionInput, "runId" | "validated">,
  retry?: IndexLockRetry,
  lock?: WriterLock,
): Promise<{ owned: true } | { outcome: "parent_dirty"; reason?: "legacy_merge"; detail: string } | undefined> {
  const { exec } = worktree
  const dir = worktree.parent.dir
  const hold = {
    outcome: "parent_dirty",
    reason: "legacy_merge",
    detail: `An older version left a memory change half finished in ${dir}. It was never checked. To undo it, first copy that folder somewhere safe. Then run git reset --merge in the original folder. This discards staged changes and conflicts you resolved by hand. To keep it, resolve any conflicts, run git add on those files, then run git commit.`,
  } as const
  const path = await gitPath(worktree, STRANDED_MERGE)
  const merging = existsSync(await gitPath(worktree, "MERGE_HEAD"))
  const marked = existsSync(path)
  if (!marked && !merging) return
  if (lock) return lock(() => healStrandedMerge(worktree, input))
  const mergeHead = merging ? await optionalRevision(exec, dir, "MERGE_HEAD") : null
  if (!marked) {
    if (mergeHead !== input.validated.tipSha) {
      // A trailer can identify the notice for a later run. It never authorizes publication.
      const message = await readFile(await gitPath(worktree, "MERGE_MSG"), "utf8").catch(() => "")
      if (!/^Omo-Run: .+/m.test(message))
        return { outcome: "parent_dirty", detail: "Parent repository contains another interrupted merge" } as const
    } else if (retry && !input.validated.dream && (await reflectionOwner(worktree, input.runId, mergeHead))) {
      return { owned: true } as const
    }
    return hold
  }
  const stranded = parseStranded(await readFile(path, "utf8").catch(() => ""))
  const head = await optionalRevision(exec, dir, "HEAD")
  if (!head) return hold
  if (!merging && !stranded?.pending) {
    const resolved = await settled(worktree, stranded, head).catch(() => undefined)
    if (resolved === undefined) return hold
    if (resolved) {
      await rm(path, { force: true })
      return
    }
  }
  if (!stranded || (merging && (stranded.pending || mergeHead !== stranded.tipSha))) return hold
  if (!stranded.pending) {
    if (!(await reflectionOwner(worktree, stranded.runId, stranded.tipSha))) return hold
    if (head !== stranded.head || !(await isAncestor(exec, dir, stranded.head, stranded.tipSha))) return hold
    if (!(await holdsExactlyTip(worktree, stranded.tipSha))) return hold
  } else if (head !== stranded.head) {
    await rm(path, { force: true })
    return
  }
  if (!retry || (stranded.pending && (await worktree.parent.status()).trim())) return
  const outcome = await mergeValidatedTip(
    { ...worktree, baseSha: stranded.head },
    {
      mode: "auto",
      runId: stranded.runId,
      summary: "recover reflection",
      validated: { tipSha: stranded.tipSha, changedPaths: [] },
      retry,
      owned: !stranded.pending,
      withWriterLock: (op) => op(),
    },
  )
  if (outcome.outcome === "merged") await rm(path, { force: true })
  else if (merging) return hold
}

export async function clearOwnedMerge(tree: ReflectionWorktree, tip: string) {
  if ((await optionalRevision(tree.exec, tree.parent.dir, "MERGE_HEAD")) !== tip) return
  for (const name of ["MERGE_MSG", "MERGE_MODE", "AUTO_MERGE", "MERGE_HEAD"]) {
    await rm(await gitPath(tree, name), { force: true })
  }
}
