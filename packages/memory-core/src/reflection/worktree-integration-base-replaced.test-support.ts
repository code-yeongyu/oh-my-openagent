import { realpathSync } from "node:fs"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitMemoryRepo, createNodeGitExec } from "../git"
import { disableFixtureAutoMaintenance } from "../git/test-repo-config.test-support"
import { validateCompletion } from "./completion-validation"
import { integrateValidatedReflection } from "./worktree-integration"
import { createReflectionWorktree, type ReflectionWorktree } from "./worktree"
import { removeTree } from "../../../../test-support/remove-tree"

const roots: string[] = []
const exec = createNodeGitExec()

export async function cleanupBaseReplacedFixtures(): Promise<void> {
  await Promise.all(roots.splice(0).map((root) => removeTree(root, { maxRetries: 10, retryDelay: 200 })))
}

export async function git(cwd: string, argv: readonly string[]): Promise<string> {
  const result = await exec.run(argv, { cwd, timeoutMs: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
  if (result.code !== 0) throw new Error(`git ${argv.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

async function addLearnedNote(dir: string): Promise<void> {
  await writeFile(join(dir, "learned.md"), "learned\n")
  await new GitMemoryRepo({ dir, agentId: "agent-one" }).commitWrite(["learned.md"], "reflect", {
    agentId: "agent-one",
    authorName: "Reflection Agent",
  })
}

/** A run reserved on a one-note repo (`memory.md`) whose own commits are `change` (default: add `learned.md`), validated. */
export async function validatedDream(change: (worktreeDir: string) => Promise<void> = addLearnedNote) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "reflection-base-replaced-")))
  roots.push(root)
  const parentDir = join(root, "memory")
  const repo = new GitMemoryRepo({ dir: parentDir, agentId: "agent-one" })
  await repo.init({ seedFiles: [{ relativePath: "memory.md", content: "base\n" }] })
  disableFixtureAutoMaintenance(parentDir)
  const worktree = await createReflectionWorktree(repo, "run-replaced", join(root, "worktrees"))
  await change(worktree.dir)
  const validation = await validateCompletion(worktree, worktree.baseSha, worktree.exec)
  if (validation.status !== "valid") throw new Error(`expected a valid dream: ${validation.status}`)
  return { parentDir, worktree, validated: { tipSha: validation.tipSha, changedPaths: validation.changedPaths } }
}

/** What a history-replacing import does to the parent: HEAD moves to a parentless snapshot with these edits. */
export async function replaceHistory(
  parentDir: string,
  edits: { readonly write?: Readonly<Record<string, string>>; readonly remove?: readonly string[] },
): Promise<string> {
  for (const [path, content] of Object.entries(edits.write ?? {})) {
    await writeFile(join(parentDir, path), content)
    await git(parentDir, ["add", "--", path])
  }
  for (const path of edits.remove ?? []) {
    await rm(join(parentDir, path))
    await git(parentDir, ["rm", "-q", "--cached", "--", path])
  }
  const tree = await git(parentDir, ["write-tree"])
  const snapshot = await git(parentDir, ["commit-tree", tree, "-m", "memory snapshot"])
  await git(parentDir, ["reset", "-q", "--hard", snapshot])
  return snapshot
}

export function integrate(
  worktree: ReflectionWorktree,
  validated: { readonly tipSha: string; readonly changedPaths: readonly string[] },
  rebaseOnReplacedBase?: boolean,
) {
  return integrateValidatedReflection(worktree, {
    mode: "auto",
    runId: "run-replaced",
    summary: "dream run-replaced",
    validated,
    withWriterLock: (operation) => operation(),
    ...(rebaseOnReplacedBase === undefined ? {} : { rebaseOnReplacedBase }),
  })
}
