import { dirname, join, resolve } from "node:path"
import { existsSync, readFile, rm, writeFile } from "../fs/resilient"
import { gitArgs } from "../git/repo-arguments"
import { readEntries } from "./completion-dream-index"
import { parseReservationRunLedger } from "./run-ledger"
import { inspect, matches } from "./worktree-publication-files"
import { mergeValidatedTip } from "./worktree-integration-merge"
import type { ReflectionWorktree } from "./worktree"
import type { ValidatedReflectionTip, WriterLock } from "./worktree-integration"
import { gitOrThrow, isAncestor, optionalRevision, runGit, type IndexLockRetry } from "./worktree-integration-git"

// Legacy merges staged the tip. New pending merges leave the index alone (#11993).
const STRANDED_MERGE = "omo-stranded-reflection-merge.json"

interface StrandedReflectionMerge {
  readonly pending?: boolean
  readonly head: string
  readonly tipSha: string
  readonly runId: string
}

export async function gitPath(tree: ReflectionWorktree, name: string) {
  const dir = tree.parent.dir
  const result = await gitOrThrow(tree.exec, dir, ["rev-parse", "--git-path", name])
  return resolve(dir, result.stdout.replace(/\r?\n$/, ""))
}

export async function singleMergeHead(path: string) {
  const raw = await readFile(path, "utf8").catch(() => "")
  return /^([a-f0-9]{40}|[a-f0-9]{64})(?:\r?\n)?$/.exec(raw)?.[1]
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

async function settled(tree: ReflectionWorktree, marker: StrandedReflectionMerge, head: string) {
  if (marker.pending) return head !== marker.head
  const dir = tree.parent.dir
  const git = async (args: readonly string[]) => (await gitOrThrow(tree.exec, dir, args)).stdout
  const ancestor = await runGit(tree.exec, dir, ["merge-base", "--is-ancestor", marker.tipSha, head])
  if (ancestor.code === 0) return true
  if (ancestor.code !== 1) return undefined
  // A configured submodule ignore rule can hide a gitlink even from git diff.
  const before = await readEntries(git, marker.head)
  const after = await readEntries(git, marker.tipSha)
  const paths = [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p))
  // Check the index and file contents separately so a mode-only change can be reviewed.
  const staged = gitArgs("--literal-pathspecs", "diff", "--cached", "--name-only", "--ignore-submodules=none")
  if (paths.length && (await git([...staged, "--", ...paths]))) return false
  const entries = head === marker.head ? before : await readEntries(git, head)
  const config = await runGit(tree.exec, dir, ["config", "--type=bool", "--get", "core.fileMode"])
  const unset = config.code === 1 && !config.stderr
  const checkMode = process.platform !== "win32" && (unset || config.stdout.trim() === "true")
  let uncertain = config.code !== 0 && !unset
  for (const path of paths) {
    if ([before, after].some((revision) => revision.get(path)?.startsWith("160000 "))) {
      uncertain = true
      continue
    }
    const [mode, oid] = entries.get(path)?.split(" ") ?? []
    if (!(await matches(tree, dir, path, oid))) return false
    if (checkMode && oid) {
      const file = await inspect(dir, path)
      if (!file || Boolean(file.mode & 0o100) !== (mode === "100755")) uncertain = true
    }
  }
  if (uncertain || (await optionalRevision(tree.exec, dir, "HEAD")) !== head) return undefined
  return true
}

// A recovering dream checks before revalidation replaces the old tip. Take the lock only for actual residue.
export async function healStrandedMerge(
  worktree: ReflectionWorktree,
  input: { readonly runId: string; readonly validated?: ValidatedReflectionTip },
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
  const mergePath = await gitPath(worktree, "MERGE_HEAD")
  const merging = existsSync(mergePath)
  const marked = existsSync(path)
  if (!marked && !merging) return
  if (lock) return lock(() => healStrandedMerge(worktree, input))
  const mergeHead = merging ? await singleMergeHead(mergePath) : undefined
  if (!marked) {
    if (!input.validated || mergeHead !== input.validated.tipSha) {
      // A trailer can identify the notice for a later run. It never authorizes publication.
      const message = await readFile(await gitPath(worktree, "MERGE_MSG"), "utf8").catch(() => "")
      if (!/^Omo-Run: .+/m.test(message))
        return { outcome: "parent_dirty", detail: "Parent repository contains another interrupted merge" } as const
    } else if (retry && !input.validated.dream && (await reflectionOwner(worktree, input.runId, mergeHead))) {
      return { owned: true } as const
    }
    return hold
  }
  const undecided = () =>
    existsSync(mergePath)
      ? hold
      : { ...hold, detail: hold.detail + ` Once the folder looks right, delete ${path} to resume reflections.` }
  const stranded = parseStranded(await readFile(path, "utf8").catch(() => ""))
  const commit = (sha: string) => optionalRevision(exec, dir, sha + "^{commit}")
  if (!stranded || !(await commit(stranded.tipSha)) || !(await commit(stranded.head))) {
    // Without the old paths, staged work could still be the merge.
    const staged = await runGit(exec, dir, ["diff", "--cached", "--quiet", "--ignore-submodules=none", "--"])
    return staged.code === 1 ? hold : undecided()
  }
  const head = await optionalRevision(exec, dir, "HEAD")
  if (!head) return undecided()
  if (merging && (stranded.pending || mergeHead !== stranded.tipSha)) return hold
  const clear = async () => {
    const conflicts = await runGit(exec, dir, ["ls-files", "--unmerged", "-z"])
    if (conflicts.code !== 0) return undecided()
    if (conflicts.stdout || existsSync(mergePath)) return hold
    await rm(path, { force: true })
  }
  if (!merging) {
    const resolved = await settled(worktree, stranded, head).catch(() => undefined)
    if (resolved === undefined) return undecided()
    if (resolved) return clear()
  }
  if (!(await reflectionOwner(worktree, stranded.runId, stranded.tipSha))) return stranded.pending ? clear() : hold
  if (!stranded.pending) {
    if (head !== stranded.head || !(await isAncestor(exec, dir, stranded.head, stranded.tipSha))) return hold
    if (!(await holdsExactlyTip(worktree, stranded.tipSha))) return hold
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
  if (outcome.outcome === "merged") return clear()
  if (merging) return hold
}

export async function clearOwnedMerge(tree: ReflectionWorktree, tip: string) {
  const names = ["MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "AUTO_MERGE"]
  const dir = tree.parent.dir
  const result = await gitOrThrow(tree.exec, dir, ["rev-parse", ...names.flatMap((name) => ["--git-path", name])])
  const paths = result.stdout.replace(/\r?\n$/, "").split(/\r?\n/)
  // A separate Git directory may itself contain a newline. Never remove an ambiguous path.
  const resolved = paths.length === names.length ? paths.map((path) => resolve(dir, path)) : []
  if (!resolved.length) for (const name of names) resolved.push(await gitPath(tree, name))
  const [mergePath, ...others] = resolved
  if (!mergePath) throw new Error("Missing merge path")
  for (const path of [...others, mergePath]) {
    if ((await singleMergeHead(mergePath)) !== tip) return
    await rm(path, { force: true })
  }
}
