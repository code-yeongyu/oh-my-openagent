import { isAbsolute, relative, resolve, sep } from "node:path"

import { readFile } from "../fs/resilient"
import { createNodeGitExec, type GitExec } from "../git"
import { FRONTMATTER_RE } from "../memfs/frontmatter-scalar"
import { describeFrontmatterViolation } from "../memfs/frontmatter-validation"
import { isMemoryContentPath } from "../memfs/paths"
import { redactSecretLikeMaterial } from "../sync/redact"
import { readDroppedTrailers as readTrailersAt, type DroppedEntry } from "./completion-repair"
import type { ReflectionWorktree } from "./worktree"

const GIT_TIMEOUT_MS = 30_000

export type { DroppedEntry }
export { agreementDrop, describeDroppedEntries } from "./completion-repair"

/** The drop report a validated tip carries, read past the gate's own link-repair commit when one sits on top. */
export async function readDroppedTrailers(
  exec: GitExec,
  dir: string,
  baseSha: string,
  tipSha: string,
): Promise<DroppedEntry[]> {
  const repair = await (await import("#memory-completion-links")).recognizeLinkRepair(exec, dir, baseSha, tipSha)
  return await readTrailersAt(exec, dir, baseSha, repair?.runTip ?? tipSha)
}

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
   * A dream may archive facts, but must preserve protected lines. In any other run (the default), a note cut to less than
   * half that lost most of its lines is restored, and so is everything under `notes/facts/` (#16207).
   */
  readonly kind?: "reflection" | "dream"
  /** Existing notes the parent restored before committing a dream's file edits. */
  readonly restoredPaths?: readonly string[]
  /** Save the proposal before any repair can hide an overlap with another writer. */
  readonly proposalTipSha?: string
  readonly child?: { agentId: string; message: string; messagePaths: readonly string[] }
  readonly onAgreementRefusal?: (tipSha: string) => Promise<void>
  readonly prepareReflection?: () => Promise<{ status: "failed"; detail: string } | undefined>
  readonly onProposal?: (tipSha: string) => Promise<void>
}

export async function validateCompletion(
  worktree: ReflectionWorktree,
  recordedBase: string,
  exec: GitExec = createNodeGitExec(),
  options: CompletionValidationOptions = {},
): Promise<CompletionValidation> {
  try {
    const gitFile = await readFile(worktree.gitFilePath, "utf8")
    const commonConfig = await readOptional(worktree.commonConfigPath)
    if (gitFile !== worktree.gitFileSnapshot || commonConfig !== worktree.commonConfigSnapshot) {
      return { status: "failed", detail: "Git administration files were modified" }
    }

    const { calculatePrivateProposal } = await import("#memory-completion-links")
    return await calculatePrivateProposal({ ...worktree, exec }, recordedBase, options, finishReflection)
  } catch (error) {
    return { status: "failed", detail: errorMessage(error) }
  }

  async function finishReflection(): Promise<CompletionValidation> {
    const failed = await options.prepareReflection?.()
    if (failed) return failed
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
    const { applyLinkRepair, recognizeLinkRepair, screenEntries } = await import("#memory-completion-links")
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

export async function listReflectionChangedPaths(
  exec: GitExec,
  dir: string,
  baseSha: string,
  tipSha: string,
): Promise<string[]> {
  const changed = await git(exec, dir, ["diff", "--name-only", "-z", `${baseSha}..${tipSha}`, "--"])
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
  for (const path of changedPaths) {
    if (!isMemoryContentPath(path)) continue
    const tipContent = bodies ? (bodies.after.get(path) ?? null) : await showOptional(exec, dir, tipSha, path)
    if (tipContent === null) continue
    const violation = describeFrontmatterViolation(tipContent)
    if (violation === null) continue
    const baseContent = bodies ? (bodies.before.get(path) ?? null) : await showOptional(exec, dir, baseSha, path)
    if (baseContent !== null && frontmatterBlock(baseContent) === frontmatterBlock(tipContent)) continue
    failures.set(path, `invalid frontmatter: ${redactSecretLikeMaterial(violation)}`)
  }
  return failures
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
