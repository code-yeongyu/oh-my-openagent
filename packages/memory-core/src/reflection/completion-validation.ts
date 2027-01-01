import { isAbsolute, relative, resolve, sep } from "node:path"
import { AGREEMENTS_PATH } from "../agreements/types"
import { readFile } from "../fs/resilient"
import { createNodeGitExec, type GitExec } from "../git"
import { rememberObjectReads } from "../git/remembered-reads"
import { parseCatFileBatch } from "../git/repo-tree"
import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"
import { describeFrontmatterViolation } from "../memfs/frontmatter-validation"
import { isMemoryContentPath } from "../memfs/paths"
import { redactSecretLikeMaterial } from "../sync/redact"
import { commitCount, readDroppedTrailers, type DroppedEntry } from "./completion-repair"
import type { ReflectionWorktree } from "./worktree"

const GIT_TIMEOUT_MS = 30_000

export type { DroppedEntry }
export { describeDroppedEntries, readDroppedTrailers } from "./completion-repair"

/**
 * `dropped` lists entries the gate removed so the valid ones could land; absent when nothing was dropped.
 * `linkRepairs` lists the changed paths only the gate's own link repair wrote (#12642); absent when there are none.
 */
export type CompletionValidation =
  | {
      status: "valid"
      tipSha: string
      changedPaths: readonly string[]
      dream?: { proposalTipSha: string; restoredPaths: readonly string[] }
      dropped?: readonly DroppedEntry[]
      linkRepairs?: readonly string[]
    }
  | { status: "no_changes"; tipSha: string; changedPaths: readonly []; dropped?: readonly DroppedEntry[] }
  | { status: "dirty_uncommitted"; detail: string }
  | { status: "failed"; detail: string }

export type DreamTokenBudgetValidation =
  | { status: "valid"; totalTokens: number; targetTokens: number }
  | { status: "budget_not_met"; totalTokens: number; targetTokens: number; detail: string }

export function validateDreamTokenBudget(input: {
  readonly origin: "manual" | "idle" | "shutdown" | "pressure"
  readonly totalTokens: number
  readonly targetTokens: number
}): DreamTokenBudgetValidation {
  // Every dream owns the target, whatever started it (#15054): an idle dream that leaves system/ above it is
  // the same miss as a pressure dream that does.
  if (input.totalTokens < input.targetTokens) {
    return { status: "valid", totalTokens: input.totalTokens, targetTokens: input.targetTokens }
  }
  return {
    status: "budget_not_met",
    totalTokens: input.totalTokens,
    targetTokens: input.targetTokens,
    detail: `Committed system/ estimate is ${input.totalTokens} tokens; ${input.origin} dream target is below ${input.targetTokens} tokens`,
  }
}

export interface CompletionValidationOptions {
  /**
   * In a dream, a note goes back to its old text when one of its lines would stand less often in the notes than
   * before; the rest of the dream lands. In any other run (the default), a note cut to less than half that lost most of its lines is restored,
   * and so is everything under `notes/facts/` (#16207).
   */
  readonly kind?: "reflection" | "dream"
  /** Existing notes the parent restored before committing a dream's file edits. */
  readonly restoredPaths?: readonly string[]
  /** Save the proposal before any repair can hide an overlap with another writer. */
  readonly proposalTipSha?: string
  readonly child?: { agentId: string; message: string; messagePaths: readonly string[] }
  readonly onDreamProposal?: (tipSha: string) => Promise<void>
}

export async function validateCompletion(
  worktree: ReflectionWorktree,
  recordedBase: string,
  everyRead: GitExec = createNodeGitExec(),
  options: CompletionValidationOptions = {},
): Promise<CompletionValidation> {
  // The steps below ask for the same tree listings, diffs and blobs: each is read once for this check.
  const exec = rememberObjectReads(everyRead)
  try {
    const gitFile = await readFile(worktree.gitFilePath, "utf8")
    const commonConfig = await readOptional(worktree.commonConfigPath)
    if (gitFile !== worktree.gitFileSnapshot || commonConfig !== worktree.commonConfigSnapshot) {
      return { status: "failed", detail: "Git administration files were modified" }
    }

    if (options.kind === "dream") {
      const { calculateDream } = await import("#memory-completion-links")
      return await calculateDream({ ...worktree, exec }, recordedBase, options)
    }
    const status = await git(exec, worktree.dir, ["status", "--porcelain"])
    if (status.stdout.trim()) return { status: "dirty_uncommitted", detail: status.stdout }

    const tip = await git(exec, worktree.dir, ["rev-parse", "--verify", "HEAD"])
    const tipSha = tip.stdout.trim()
    if (!tipSha) return { status: "failed", detail: "Reflection branch has no HEAD commit" }

    const based = await run(exec, worktree.dir, ["merge-base", "--is-ancestor", recordedBase, tipSha])
    if (based.code !== 0) {
      return { status: "failed", detail: "Reflection branch is not based on the recorded launch SHA" }
    }
    if (tipSha === recordedBase) {
      return { status: "no_changes", tipSha, changedPaths: [] }
    }

    // A tip that is provably the gate's own earlier link repair is set aside, so the run is screened alone and the
    // repair is recomputed on the screened tip; the screen never sees, drops or squashes the repair.
    // The link repair is a lazy sidecar in bundles that map `#memory-completion-links` (omo-senpi's omo.js).
    const { applyLinkRepair, recognizeLinkRepair } = await import("#memory-completion-links")
    const prior = await recognizeLinkRepair(exec, worktree.dir, recordedBase, tipSha)
    if (prior !== undefined) await git(exec, worktree.dir, ["reset", "-q", "--hard", prior.runTip])
    const screened = await screenEntries(exec, worktree, recordedBase, prior?.runTip ?? tipSha)
    if (screened.status !== "valid") return screened
    const dropped = (screened.dropped ?? []).map((entry) => entry.path)
    const repair = await applyLinkRepair(exec, worktree.dir, recordedBase, screened.tipSha, dropped, prior)
    if (repair === undefined) return screened
    const changedPaths = await listReflectionChangedPaths(exec, worktree.dir, recordedBase, repair.tipSha)
    return {
      ...screened,
      tipSha: repair.tipSha,
      changedPaths,
      ...(repair.linkRepairs.length === 0 ? {} : { linkRepairs: repair.linkRepairs }),
    }
  } catch (error) {
    return { status: "failed", detail: errorMessage(error) }
  }
}

/** The changed paths a run restricted to `allowed` may not land; the gate's own link repairs never count against it. */
export function pathsOutsideTarget(
  validation: { readonly changedPaths: readonly string[]; readonly linkRepairs?: readonly string[] },
  allowed: readonly string[],
): string[] {
  const repairs = new Set(validation.linkRepairs ?? [])
  return validation.changedPaths.filter((path) => !allowed.includes(path) && !repairs.has(path))
}

const MAX_REPAIR_ROUNDS = 3

/**
 * One entry that fails validation must not discard the run's valid entries.
 *
 * This REWRITES the run's branch when an entry is dropped (one commit on the base without the dropped paths),
 * also when a caller only probes eligibility, and also on a later failure: a run that then
 * fails is discarded, so the rewrite is never merged. The squashed commit carries one
 * `Omo-Completion-Dropped` trailer per dropped entry, so validating the branch again reports them and keeps them
 * out, also when a stopped repair left some of them in the worktree and a recovery committed them again. Each round collects
 * every per-entry failure (secret-like content or name, invalid frontmatter, a protected note, most of a note lost; a removed note that a note left as it was still links to); when there are any,
 * the branch is rewritten without those entries and screened again. Structural refusals (a path
 * escaping the repository, no changed paths) still fail the whole run.
 */
async function screenEntries(
  exec: GitExec,
  worktree: ReflectionWorktree,
  recordedBase: string,
  startTip: string,
): Promise<CompletionValidation> {
  const { findLinkedRemovals, findProtectedNotes, findSecretLikeFailures, findShrunkNotes, squashWithoutPaths } =
    await import("#memory-completion-links")
  const dir = worktree.dir
  const dropped = new Map<string, string>()
  // A retry can start on a repair commit: what that repair left out still counts, and is reported again.
  for (const entry of await readDroppedTrailers(exec, dir, recordedBase, startTip)) {
    dropped.set(entry.path, entry.reason)
  }
  const droppedList = (): { dropped?: DroppedEntry[] } =>
    dropped.size === 0 ? {} : { dropped: [...dropped].map(([path, reason]) => ({ path, reason })) }
  let tipSha = startTip
  for (let round = 0; ; round += 1) {
    if (tipSha === recordedBase) return { status: "no_changes", tipSha, changedPaths: [], ...droppedList() }
    const changedPaths = await listReflectionChangedPaths(exec, dir, recordedBase, tipSha)
    // Everything was taken out: the tip is a commit with the base's tree that only carries the report.
    if (changedPaths.length === 0 && dropped.size > 0) {
      return { status: "no_changes", tipSha, changedPaths: [], ...droppedList() }
    }
    for (const path of changedPaths) {
      if (!isConfinedRepoPath(worktree.parent.dir, path) || path.split("/").includes(".git")) {
        return { status: "failed", detail: `Changed path escapes the memory repository: ${path}` }
      }
    }
    // Rename detection is off here on purpose: `git mv system/agreements.md elsewhere` must read as a deletion.
    const ledger = await git(exec, dir, [
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      `${recordedBase}..${tipSha}`,
      "--",
      AGREEMENTS_PATH,
    ])
    if (ledger.stdout.split("\0").some(Boolean)) {
      return {
        status: "failed",
        detail: `Reflection may not modify ${AGREEMENTS_PATH}; agreements change only through the facts lane and /agreements`,
      }
    }
    const secrets = await findSecretLikeFailures((argv, stdin) => run(exec, dir, argv, stdin), recordedBase, tipSha)
    const invalid = await findFrontmatterFailures(exec, dir, recordedBase, tipSha, changedPaths)
    const kept = await findProtectedNotes(
      (argv, stdin) => git(exec, dir, argv, stdin),
      recordedBase,
      tipSha,
      "reflection",
    )
    for (const [path, reason] of kept) invalid.set(path, reason)
    for (const path of changedPaths) {
      const reason = dropped.get(path)
      if (reason !== undefined) invalid.set(path, reason)
    }
    // Checked on the notes that will land: an entry about to be dropped is out of the branch in the next round.
    if (secrets.length === 0 && invalid.size === 0) {
      const losses = await findShrunkNotes((argv) => git(exec, dir, argv), recordedBase, tipSha)
      for (const [path, reason] of losses) invalid.set(path, reason)
    }
    // A note that is taken out keeps its old links, and so does the agreements ledger, which no run may change: a
    // note they lead to stays as well, in this same round.
    const taken = [...dropped.keys(), ...invalid.keys(), ...secrets.map((failure) => failure.path)]
    const stays = new Set([AGREEMENTS_PATH, ...taken])
    for (const [path, reason] of await findLinkedRemovals(exec, dir, recordedBase, tipSha, stays)) {
      if (!invalid.has(path)) invalid.set(path, reason)
    }
    if (secrets.length === 0 && invalid.size === 0 && changedPaths.length === 0) {
      return { status: "failed", detail: "Reflection commits contain no changed paths" }
    }
    if (secrets.length === 0 && invalid.size === 0) return { status: "valid", tipSha, changedPaths, ...droppedList() }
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

export async function listReflectionChangedPaths(
  exec: GitExec,
  dir: string,
  baseSha: string,
  tipSha: string,
): Promise<string[]> {
  // Without rename detection: a moved note changes two paths, and a scope check has to see the one that went away.
  const changed = await git(exec, dir, ["diff", "--no-renames", "--name-only", "-z", `${baseSha}..${tipSha}`, "--"])
  return changed.stdout.split("\0").filter(Boolean)
}

/**
 * A reflection may not introduce or alter frontmatter that a strict YAML
 * consumer rejects. Legacy files whose frontmatter block is byte-identical to
 * the base are the normalizer's job, not the reflection's, so a body-only edit
 * of one still passes.
 */
export async function findFrontmatterFailures(
  exec: GitExec,
  dir: string,
  baseSha: string,
  tipSha: string,
  changedPaths: readonly string[],
  bodies?: { before: ReadonlyMap<string, string>; after: ReadonlyMap<string, string> },
): Promise<Map<string, string>> {
  const failures = new Map<string, string>()
  const paths = changedPaths.filter(isMemoryContentPath)
  const tip = bodies?.after ?? (await textsAt(exec, dir, tipSha, new Set(paths)))
  for (const path of paths) {
    const tipContent = tip.get(path)
    if (tipContent === undefined) continue
    const violation = describeFrontmatterViolation(tipContent)
    if (violation === null) continue
    const baseContent = bodies ? (bodies.before.get(path) ?? null) : await showOptional(exec, dir, baseSha, path)
    if (baseContent !== null && frontmatterBlock(baseContent) === frontmatterBlock(tipContent)) continue
    failures.set(path, `invalid frontmatter: ${redactSecretLikeMaterial(violation)}`)
  }
  return failures
}

/** The text of each of `paths` that is a file at `revision`, read with two git processes however many there are. */
export async function textsAt(
  exec: GitExec,
  dir: string,
  revision: string,
  paths: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const texts = new Map<string, string>()
  if (paths.size === 0) return texts
  const listed = await git(exec, dir, ["ls-tree", "-r", "-z", "--full-tree", revision])
  const ids = new Map<string, string>()
  for (const record of listed.stdout.split("\0")) {
    const tab = record.indexOf("\t")
    const [, type, oid] = record.slice(0, tab).split(" ")
    const path = record.slice(tab + 1)
    if (type === "blob" && oid !== undefined && paths.has(path)) ids.set(path, oid)
  }
  if (ids.size === 0) return texts
  const batch = await git(exec, dir, ["cat-file", "--batch"], `${[...new Set(ids.values())].join("\n")}\n`)
  const blobs = parseCatFileBatch(batch.stdoutBytes ?? Buffer.from(batch.stdout))
  for (const [path, oid] of ids) {
    const text = blobs.get(oid)
    if (text === undefined) throw new Error(`Cannot read memory blob ${oid}`)
    texts.set(path, text)
  }
  return texts
}

export function frontmatterBlock(content: string): string | null {
  const match = FRONTMATTER_RE.exec(content.replace(/\r\n?/g, "\n"))
  return match?.[1] ?? null
}

/**
 * Reads one blob, or null when the path is absent at that revision. `git show rev:path` would fall back to reading a
 * missing glob-named path (`k*.md`, `k[x].md`) as a pathspec and exit 0 with empty output; `cat-file blob` takes
 * only an object name, so a missing path is always a failure, never a pattern.
 */
async function showOptional(exec: GitExec, dir: string, revision: string, path: string): Promise<string | null> {
  const result = await run(exec, dir, ["cat-file", "blob", `${revision}:${path}`])
  return result.code === 0 ? result.stdout : null
}

export function isConfinedRepoPath(root: string, path: string): boolean {
  if (!path || isAbsolute(path) || path.includes("\0")) return false
  const destination = resolve(root, path)
  const rel = relative(resolve(root), destination)
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null
    throw error
  }
}

async function git(exec: GitExec, cwd: string, argv: readonly string[], stdin?: string) {
  const result = await run(exec, cwd, argv, stdin)
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${argv.join(" ")} failed`)
  return result
}

function run(exec: GitExec, cwd: string, argv: readonly string[], stdin?: string) {
  return exec.run(argv, {
    cwd,
    timeoutMs: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    ...(stdin === undefined ? {} : { stdin }),
  })
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
