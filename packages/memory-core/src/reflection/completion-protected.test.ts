import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { GitMemoryRepo } from "../git"
import { disableFixtureAutoMaintenance } from "../git/test-repo-config.test-support"
import { validateCompletion } from "./completion-validation"
import { integrateValidatedReflection } from "./worktree-integration"
import { createReflectionWorktree } from "./worktree"
import { removeTree } from "../../../../test-support/remove-tree"

setDefaultTimeout(30_000)
const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTree(root, { maxRetries: 10, retryDelay: 200 })))
})

const note = (body: string, header = "") => `---\ndescription: Test note\n${header}---\n${body}\n`
const SEED = {
  "notes/facts/2026-12.md": note("- fact"),
  "notes/locked.md": note("locked", "read_only: true\n"),
  "notes/topic.md": note("topic"),
  "reference/quoted.md": note("read_only: true"),
}

/** Commits past the hook what reached the branch some other way; null deletes. Answers the gate's verdict and the tree. */
async function land(kind: "reflection" | "dream", changes: Readonly<Record<string, string | null>>) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "reflection-protected-")))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "memory"), agentId: "agent-one" })
  await repo.init({ seedFiles: Object.entries(SEED).map(([relativePath, content]) => ({ relativePath, content })) })
  disableFixtureAutoMaintenance(repo.dir)
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  for (const [path, content] of Object.entries(changes)) {
    const file = join(worktree.dir, path)
    if (content === null) await rm(file)
    else {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, content)
    }
  }
  for (const argv of [
    ["add", "-A"],
    ["-c", "user.name=a", "-c", "user.email=a@example.com", "commit", "-q", "--no-verify", "-m", "x"],
  ])
    expect((await worktree.exec.run(argv, { cwd: worktree.dir, timeoutMs: 30_000 })).code).toBe(0)
  const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec, { kind })
  const read = async (path: string) => await readFile(join(repo.dir, path), "utf8").catch(() => undefined)
  if (result.status === "no_changes") return { result, read }
  if (result.status !== "valid") throw new Error(JSON.stringify(result))
  const integration = await integrateValidatedReflection(worktree, {
    mode: "auto",
    runId: "run-1",
    summary: "Keep protected notes",
    validated: result,
    withWriterLock: (operation) => operation(),
  })
  expect(integration.outcome).toBe("merged")
  return { result, read }
}

describe("what a run may not do to an existing note (#16207)", () => {
  it("#given a reflection that touched protected notes #when it is validated #then they are restored and its other note lands", async () => {
    const { result, read } = await land("reflection", {
      "notes/facts/2026-12.md": note("- fact\n- another"),
      "notes/facts/2027-01.md": note("- new"),
      "notes/locked.md": null,
      "notes/topic.md": "",
      "reference/quoted.md": note("edited"),
    })

    expect(result).toMatchObject({ status: "valid", changedPaths: ["reference/quoted.md"] })
    const reasons = Object.fromEntries(
      "dropped" in result ? (result.dropped ?? []).map((entry) => [entry.path, entry.reason]) : [],
    )
    expect(reasons).toEqual({
      "notes/facts/2026-12.md": expect.stringContaining("facts writer"),
      "notes/facts/2027-01.md": expect.stringContaining("facts writer"),
      "notes/locked.md": expect.stringContaining("read_only"),
      "notes/topic.md": expect.stringContaining("empty"),
    })
    for (const path of ["notes/facts/2026-12.md", "notes/locked.md", "notes/topic.md"] as const)
      expect(await read(path)).toBe(SEED[path])
    expect(await read("notes/facts/2027-01.md")).toBeUndefined()
  })

  it("#given a read_only refusal #when a dream archives facts #then only a verbatim move may remove the source", async () => {
    const facts = "notes/facts/2026-12.md"
    const locked = "notes/locked.md"
    const archive = "# Archive\n\n- 2026-12 (notes/facts/2026-12.md): one fact, kept in short.\n"
    const changes = { [facts]: null, [locked]: note("changed", "read_only: true\n") }

    const moved = await land("dream", { ...changes, "ARCHIVE.md": archive + "- fact\n" })
    expect(moved.result).toMatchObject({
      status: "valid",
      changedPaths: ["ARCHIVE.md", facts],
      dropped: [{ path: locked }],
    })
    expect(await moved.read(locked)).toBe(SEED[locked])
    expect(await moved.read(facts)).toBeUndefined()
    expect(await moved.read("ARCHIVE.md")).toBe(archive + "- fact\n")

    const summarized = await land("dream", { ...changes, "ARCHIVE.md": archive })
    expect(summarized.result).toMatchObject({
      status: "no_changes",
      changedPaths: [],
      dropped: [{ path: locked }, { path: facts }, { path: "ARCHIVE.md" }],
    })
    expect(await summarized.read(locked)).toBe(SEED[locked])
    expect(await summarized.read(facts)).toBe(SEED[facts])
    expect(await summarized.read("ARCHIVE.md")).toBeUndefined()
  })
})
