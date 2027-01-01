import { mkdir, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { commitAll, git, linkFixture, put } from "./completion-links.test-support"
import { createReflectionWorktree, type ReflectionWorktree } from "./worktree"
import { integrateValidatedReflection } from "./worktree-integration"

// Both release writers supply the worktree snapshots, run identity and deadlines before validation.
export async function writeLedger(tree: ReflectionWorktree, runId: string, kind: string, tipSha?: string) {
  const run = join(dirname(dirname(tree.dir)), "reflection", "runs", runId)
  await mkdir(run, { recursive: true })
  const path = join(run, "ledger.json")
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      runId,
      kind,
      trigger: kind === "dream" ? "dream" : "manual",
      ...(kind === "dream" && { origin: "manual" }),
      category: "quick",
      attempt: 1,
      model: "test/model",
      conversationIds: [],
      startedAt: new Date().toISOString(),
      hardDeadlineAt: 10000,
      terminationGraceMs: 5000,
      deadlineAt: 15000,
      mergePolicy: "auto",
      worktreeDir: tree.dir,
      worktreeBranch: tree.branch,
      baseSha: tree.baseSha,
      gitFilePath: tree.gitFilePath,
      gitFileSnapshot: tree.gitFileSnapshot,
      commonConfigPath: tree.commonConfigPath,
      commonConfigSnapshot: tree.commonConfigSnapshot,
      validatedTipSha: tipSha,
    }),
  )
  return path
}

export async function legacy(separate: boolean, kind = "dream", marked = true) {
  let tree = await linkFixture({ "rule.md": "original\n", "other.md": "independent\n" })
  const repo = tree.parent
  const root = repo.dir
  const worktrees = dirname(tree.dir)
  if (separate) {
    await git(root, "init", "-q", "--separate-git-dir", join(dirname(root), "git data"))
    await git(root, "worktree", "repair", tree.dir)
    tree = {
      ...tree,
      commonConfigPath: resolve(await git(root, "rev-parse", "--path-format=absolute", "--git-path", "config")),
    }
  }
  const runId = "run-1"
  await put(tree.dir, "rule.md", "changed\n")
  await put(tree.dir, "system/draft.md", "addition\n")
  await commitAll(tree.dir, "legacy edit")
  const tipSha = await git(tree.dir, "rev-parse", "HEAD")
  const ledger = await writeLedger(tree, runId, kind, tipSha)
  await git(
    root,
    "merge",
    "--no-ff",
    "--no-commit",
    tipSha,
    "-m",
    "merge(reflection): fixture",
    "-m",
    "Omo-Run: " + runId,
  )
  const path = async (name: string) =>
    resolve(await git(root, "rev-parse", "--path-format=absolute", "--git-path", name))
  const marker = await path("omo-stranded-reflection-merge.json")
  const mergeHead = await path("MERGE_HEAD")
  if (marked) await writeFile(marker, JSON.stringify({ head: tree.baseSha, tipSha, runId }))
  const integrate = async (id: string, exec = tree.exec) => {
    const next = id === runId ? tree : await createReflectionWorktree(repo, id, worktrees)
    if (id !== runId) {
      await put(next.dir, id + ".md", id)
      await commitAll(next.dir, id)
    }
    return integrateValidatedReflection(
      { ...next, exec },
      {
        mode: "auto",
        runId: id,
        summary: id,
        withWriterLock: (op) => op(),
        validated: { tipSha: await git(next.dir, "rev-parse", "HEAD"), changedPaths: [id + ".md"] },
      },
    )
  }
  return { tree, ledger, root, marker, mergeHead, integrate, tipSha, index: await path("index") }
}
