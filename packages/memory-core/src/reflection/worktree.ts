import { existsSync } from "../fs/resilient"
import { mkdir, readFile, rm } from "../fs/resilient"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { GitMemoryRepo, createNodeGitExec, type GitExec } from "../git"
import { describeDroppedEntries, pathsOutsideTarget, validateCompletion } from "./completion-validation"
import { preflightReflectionDescriptions, type DescriptionPreflightWarn } from "./description-preflight"
import { cleanupReflectionWorktree, integrateValidatedReflection } from "./worktree-integration"

const GIT_TIMEOUT_MS = 30_000

import type { ReflectionOutcome } from "./machine"
export type { ReflectionOutcome }

export interface ReflectionWorktree {
  readonly afterPublicationWrite?: () => void
  readonly parent: GitMemoryRepo
  readonly dir: string
  readonly branch: string
  readonly baseSha: string
  readonly gitFilePath: string
  readonly gitFileSnapshot: string
  readonly commonConfigPath: string
  readonly commonConfigSnapshot: string | null
  readonly exec: GitExec
}

export interface ReflectionCleanupReceipt {
  readonly worktreeRemoved: boolean
  readonly branchRemoved: boolean
}

export interface ReflectionWorktreeIdentity {
  readonly dir: string
  readonly branch: string
}

export interface ReflectionFinalizeResult {
  readonly status: ReflectionOutcome
  readonly detail?: string
  readonly cleanup: ReflectionCleanupReceipt
}

type WriterLock = <T>(operation: () => Promise<T>) => Promise<T>

export type ReflectionFinalizeOptions = (
  | {
      readonly mode: "auto"
      readonly summary: string
      readonly runId?: string
      readonly allowedPaths?: readonly string[]
      readonly withWriterLock: WriterLock
    }
  | { readonly mode: "explicit"; readonly withWriterLock: WriterLock }
) & { readonly warn?: DescriptionPreflightWarn }

export async function createReflectionWorktree(
  repo: GitMemoryRepo,
  runId: string,
  worktreesDir: string,
  exec: GitExec = createNodeGitExec(),
  beforeCreate?: (identity: ReflectionWorktreeIdentity) => void | Promise<void>,
): Promise<ReflectionWorktree> {
  if (!isAbsolute(worktreesDir)) throw new TypeError("worktreesDir must be absolute")
  const baseSha = await repo.head()
  if (!baseSha) throw new Error("Cannot create a reflection worktree without a parent HEAD")

  const id = sanitizeRunId(runId)
  const suffix = `${Date.now()}-${id}`
  const branch = `memory/reflection-${suffix}`
  const dir = join(resolve(worktreesDir), suffix)
  await beforeCreate?.({ dir, branch })

  try {
    await mkdir(worktreesDir, { recursive: true })
    await repo.worktreeAdd(dir, branch, baseSha)
    const gitFilePath = join(dir, ".git")
    const gitFileSnapshot = await readFile(gitFilePath, "utf8")
    const commonDirResult = await git(exec, repo.dir, ["rev-parse", "--git-common-dir"])
    const rawCommonDir = commonDirResult.stdout.trim()
    const commonDir = isAbsolute(rawCommonDir) ? rawCommonDir : resolve(repo.dir, rawCommonDir)
    const commonConfigPath = join(commonDir, "config")
    const commonConfigSnapshot = await readOptional(commonConfigPath)
    return {
      parent: repo,
      dir,
      branch,
      baseSha,
      gitFilePath,
      gitFileSnapshot,
      commonConfigPath,
      commonConfigSnapshot,
      exec,
    }
  } catch (error) {
    await removeWorktreeAndBranch(repo, dir, branch, exec)
    throw error
  }
}

export async function discardReflectionWorktree(
  repo: GitMemoryRepo,
  dir: string,
  branch: string,
  exec: GitExec = createNodeGitExec(),
): Promise<ReflectionCleanupReceipt> {
  return removeWorktreeAndBranch(repo, dir, branch, exec)
}

export async function finalizeReflectionWorktree(
  worktree: ReflectionWorktree,
  options: ReflectionFinalizeOptions,
  retries = 2,
  proposalTipSha?: string,
): Promise<ReflectionFinalizeResult> {
  let status: ReflectionOutcome = "failed"
  let detail: string | undefined

  try {
    let refused = false
    const validation = await validateCompletion(worktree, worktree.baseSha, worktree.exec, {
      proposalTipSha,
      onProposal: async (tip) => {
        proposalTipSha = tip
      },
      onAgreementRefusal: async () => {
        refused = true
      },
      prepareReflection: async () => {
        await preflightReflectionDescriptions(worktree, worktree.baseSha, worktree.exec, options.warn)
        return undefined
      },
    })
    const droppedNote =
      "dropped" in validation && validation.dropped?.length ? describeDroppedEntries(validation.dropped) : undefined
    if (validation.status !== "valid") {
      status = validation.status
      detail = "detail" in validation ? validation.detail : droppedNote
    } else if (
      options.mode === "auto" &&
      options.allowedPaths !== undefined &&
      pathsOutsideTarget(validation, options.allowedPaths).length > 0
    ) {
      detail = [
        `Dream document maintenance changed paths outside its target: ${validation.changedPaths.join(", ")}`,
        droppedNote,
      ]
        .filter(Boolean)
        .join(" ")
    } else {
      const integrated = await integrateValidatedReflection(worktree, {
        mode: options.mode === "auto" ? "auto" : "integration",
        runId: options.mode === "auto" ? (options.runId ?? worktree.branch) : worktree.branch,
        summary: options.mode === "auto" ? options.summary : "external integration",
        validated: refused ? validation : { ...validation, messageTip: proposalTipSha },
        withWriterLock: options.withWriterLock,
      })
      if (integrated.reason === "agreement_log_changed" && retries > 0)
        return finalizeReflectionWorktree(worktree, options, retries - 1, proposalTipSha)
      status = integrated.outcome
      detail = [...new Set([integrated.detail, droppedNote])].filter(Boolean).join("; ") || undefined
    }
  } catch (error) {
    detail = errorMessage(error)
  }

  // Cleanup is bookkeeping, not integration: demoting a landed reflection to "failed" here would
  // re-reflect content that is already in the parent. The leftovers are reclaimed by the orphan
  // sweep instead, so the receipt only annotates the outcome it observed. A dirty parent is
  // environmental: the validated branch is kept so finalizing it again once the parent is clean
  // repeats only the integration, never the model run (#15414).
  if (status === "parent_dirty") {
    return { status, ...(detail ? { detail } : {}), cleanup: { worktreeRemoved: false, branchRemoved: false } }
  }
  const cleanup = await cleanupReflectionWorktree(worktree)
  if (!cleanup.worktreeRemoved || !cleanup.branchRemoved) {
    detail = [detail, "Reflection cleanup did not fully complete"].filter(Boolean).join("; ")
  }
  return { status, ...(detail ? { detail } : {}), cleanup }
}

async function removeWorktreeAndBranch(
  repo: GitMemoryRepo,
  dir: string,
  branch: string,
  exec: GitExec,
): Promise<ReflectionCleanupReceipt> {
  await repo.worktreeRemove(dir, true).catch(() => undefined)
  await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  await run(exec, repo.dir, ["worktree", "prune"])
  await run(exec, repo.dir, ["branch", "-D", branch])
  const listed = await run(exec, repo.dir, ["worktree", "list", "--porcelain"])
  const branchRef = await run(exec, repo.dir, ["show-ref", "--verify", `refs/heads/${branch}`])
  return {
    worktreeRemoved: !existsSync(dir) && !listed.stdout.split(/\r?\n/).includes(`worktree ${resolve(dir)}`),
    branchRemoved: branchRef.code !== 0,
  }
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8")
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null
    throw error
  }
}

async function git(exec: GitExec, cwd: string, argv: readonly string[]) {
  const result = await run(exec, cwd, argv)
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${argv.join(" ")} failed`)
  return result
}

function run(exec: GitExec, cwd: string, argv: readonly string[]) {
  return exec.run(argv, { cwd, timeoutMs: GIT_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
}

function sanitizeRunId(runId: string): string {
  const id = basename(runId.trim())
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
  if (!id || id === "." || id === "..") throw new TypeError("runId must contain a safe identifier")
  return id.slice(0, 80)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A retained original may still be open in another process even after settlement. */
export function keptNotesFolder(runId: string) {
  return ".git/omo-kept/" + sanitizeRunId(runId)
}

export function refusedPublication(tree: ReflectionWorktree, runId: string) {
  return join(dirname(tree.commonConfigPath), "omo-refused-" + sanitizeRunId(runId))
}
