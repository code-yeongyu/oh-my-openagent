import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitMemoryRepo, createNodeGitExec } from "../git"
import { disableFixtureAutoMaintenance } from "../git/test-repo-config.test-support"
import { validateCompletion } from "./completion-validation"
import { integrateValidatedReflection, probeReflectionIntegration } from "./worktree-integration"
import { createReflectionWorktree, type ReflectionWorktree } from "./worktree"
import { removeTree } from "../../../../test-support/remove-tree"

setDefaultTimeout(30_000)

const roots: string[] = []
const exec = createNodeGitExec()
const unlocked = <T>(operation: () => Promise<T>) => operation()

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTree(root, { maxRetries: 10, retryDelay: 200 })))
})

async function git(cwd: string, argv: readonly string[]): Promise<string> {
  const result = await exec.run(argv, { cwd, timeoutMs: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
  if (result.code !== 0) throw new Error(`git ${argv.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

async function validatedDream() {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "reflection-base-replaced-")))
  roots.push(root)
  const parentDir = join(root, "memory")
  const repo = new GitMemoryRepo({ dir: parentDir, agentId: "agent-one" })
  await repo.init({ seedFiles: [{ relativePath: "memory.md", content: "base\n" }] })
  disableFixtureAutoMaintenance(parentDir)
  const worktree = await createReflectionWorktree(repo, "run-replaced", join(root, "worktrees"))
  await writeFile(join(worktree.dir, "learned.md"), "learned\n")
  await new GitMemoryRepo({ dir: worktree.dir, agentId: "agent-one" }).commitWrite(["learned.md"], "reflect", {
    agentId: "agent-one",
    authorName: "Reflection Agent",
  })
  const validation = await validateCompletion(worktree, worktree.baseSha, worktree.exec)
  if (validation.status !== "valid") throw new Error(`expected a valid dream: ${validation.status}`)
  return { parentDir, worktree, validated: { tipSha: validation.tipSha, changedPaths: validation.changedPaths } }
}

/** What a history-replacing import does to the parent: HEAD moves to a parentless snapshot of `files`. */
async function replaceHistory(parentDir: string, files: Readonly<Record<string, string>>): Promise<string> {
  for (const [path, content] of Object.entries(files)) {
    await writeFile(join(parentDir, path), content)
    await git(parentDir, ["add", "--", path])
  }
  const tree = await git(parentDir, ["write-tree"])
  const snapshot = await git(parentDir, ["commit-tree", tree, "-m", "memory snapshot"])
  await git(parentDir, ["reset", "-q", "--hard", snapshot])
  return snapshot
}

function integrate(worktree: ReflectionWorktree, validated: { tipSha: string; changedPaths: readonly string[] }) {
  return integrateValidatedReflection(worktree, {
    mode: "auto",
    runId: "run-replaced",
    summary: "dream run-replaced",
    validated,
    withWriterLock: unlocked,
  })
}

describe("reflection integration after the parent's history was replaced (#15918)", () => {
  it("#given the base was replaced by an unrelated snapshot the dream still applies to #when integrating #then the dream lands on the snapshot without the old history", async () => {
    // given
    const { parentDir, worktree, validated } = await validatedDream()
    const snapshot = await replaceHistory(parentDir, { "memory.md": "base\n" })

    // when
    const result = await integrate(worktree, validated)

    // then
    expect(result.outcome).toBe("merged")
    expect(result.detail ?? "").not.toContain("unrelated histories")
    expect(await readFile(join(parentDir, "learned.md"), "utf8")).toBe("learned\n")
    await git(parentDir, ["merge-base", "--is-ancestor", snapshot, "HEAD"])
    const oldBase = await exec.run(["merge-base", "--is-ancestor", worktree.baseSha, "HEAD"], {
      cwd: parentDir,
      timeoutMs: 30_000,
    })
    expect(oldBase.code).not.toBe(0)
    const trailers = await git(parentDir, ["show", "-s", "--format=%(trailers:only,unfold)", "HEAD"])
    expect(trailers).toContain("Omo-Run: run-replaced")
    expect(trailers).toContain(`Omo-Rebased-From: ${validated.tipSha}`)
  })

  it("#given a rebased dream already landed #when a resumed run probes its validated tip #then it reads as integrated", async () => {
    // given
    const { parentDir, worktree, validated } = await validatedDream()
    await replaceHistory(parentDir, { "memory.md": "base\n" })
    const landed = await integrate(worktree, validated)

    // when
    const probe = await probeReflectionIntegration(worktree, {
      mode: "auto",
      runId: "run-replaced",
      validatedTipSha: validated.tipSha,
    })

    // then
    expect(probe).toEqual({ status: "integrated", evidence: "receipt", integrationSha: landed.integrationSha ?? "" })
  })

  it("#given the replaced base conflicts with the dream's change #when integrating #then it ends no_changes as base_replaced and leaves the parent untouched", async () => {
    // given
    const { parentDir, worktree, validated } = await validatedDream()
    const snapshot = await replaceHistory(parentDir, { "learned.md": "already different\n" })

    // when
    const result = await integrate(worktree, validated)

    // then
    expect(result.outcome).toBe("no_changes")
    expect(result.reason).toBe("base_replaced")
    expect(result.detail ?? "").not.toContain("unrelated histories")
    expect(await git(parentDir, ["rev-parse", "HEAD"])).toBe(snapshot)
    expect(await git(parentDir, ["status", "--porcelain"])).toBe("")
    expect(await readFile(join(parentDir, "learned.md"), "utf8")).toBe("already different\n")
  })
})
