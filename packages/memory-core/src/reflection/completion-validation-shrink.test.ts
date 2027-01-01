import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { GitMemoryRepo } from "../git"
import { disableFixtureAutoMaintenance } from "../git/test-repo-config.test-support"
import { validateCompletion } from "./completion-validation"
import { createReflectionWorktree } from "./worktree"
import { integrateValidatedReflection } from "./worktree-integration"
import { removeTree } from "../../../../test-support/remove-tree"

const roots: string[] = []
const LEDGER = "reference/journal/2026-12.md"
const OTHER = "notes/topic.md"
const facts = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => `- [2026-12-24] fact number ${from + index}`)
const note = (lines: readonly string[]) => `---\ndescription: Test note\n---\n${lines.join("\n")}\n`

setDefaultTimeout(process.platform === "win32" ? 30_000 : 20_000)

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTree(root, { maxRetries: 10, retryDelay: 200 })))
})

async function fixture(ledger: string, others: Readonly<Record<string, string>> = {}) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "reflection-shrink-")))
  roots.push(root)
  const parentDir = join(root, "memory")
  const repo = new GitMemoryRepo({ dir: parentDir, agentId: "agent-one" })
  await repo.init({
    seedFiles: Object.entries({ [LEDGER]: ledger, ...others }).map(([relativePath, content]) => ({
      relativePath,
      content,
    })),
  })
  disableFixtureAutoMaintenance(parentDir)
  return { parentDir, worktree: await createReflectionWorktree(repo, "run-1", join(root, "worktrees")) }
}

async function commit(dir: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  await new GitMemoryRepo({ dir, agentId: "agent-one" }).commitWrite(Object.keys(files), "reflect", {
    agentId: "agent-one",
    authorName: "Reflection Agent",
  })
}

describe("reflection completion refuses a rewrite that loses most of a note (#16207)", () => {
  it("#given a long ledger #when the run replaces it with a few lines #then the ledger is restored and the other note is kept", async () => {
    const ledger = note(facts(0, 300))
    const { worktree } = await fixture(ledger)
    await commit(worktree.dir, { [LEDGER]: note(["# December", "", ...facts(900, 901)]), [OTHER]: note(["learned"]) })

    const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec)

    expect(result).toMatchObject({ status: "valid", changedPaths: [OTHER], dropped: [{ path: LEDGER }] })
    expect(await readFile(join(worktree.dir, LEDGER), "utf8")).toBe(ledger)
  })

  it("#given a ledger with a heading above every fact #when only one heading and one line are left #then the ledger is restored", async () => {
    const ledger = note(facts(0, 300).flatMap((fact) => ["## Record", fact]))
    const { worktree } = await fixture(ledger)
    await commit(worktree.dir, { [LEDGER]: note(["## Record", "one"]), [OTHER]: note(["learned"]) })

    const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec)

    expect(result).toMatchObject({ status: "valid", changedPaths: [OTHER], dropped: [{ path: LEDGER }] })
    expect(await readFile(join(worktree.dir, LEDGER), "utf8")).toBe(ledger)
  })

  it("#given notes whose lost lines survive only in another shrunk note #when validated #then all are restored and a valid note is kept", async () => {
    const own = [facts(0, 200), facts(1000, 1300), facts(2000, 2700), facts(3000, 4000)] as const
    const path = (index: number) => `reference/n${index}.md`
    const { worktree } = await fixture(
      note(["- one"]),
      Object.fromEntries(own.map((lines, index) => [path(index), note(lines)])),
    )
    await commit(worktree.dir, {
      [path(0)]: note(["- short"]),
      [path(1)]: note(own[0].slice(0, 130)),
      [path(2)]: note(own[1].slice(0, 160)),
      [path(3)]: note(own[2].slice(0, 360)),
      [OTHER]: note(["learned"]),
    })

    const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec)

    expect(result).toMatchObject({ status: "valid", changedPaths: [OTHER] })
    expect("dropped" in result && result.dropped?.map((entry) => entry.path).sort()).toEqual([0, 1, 2, 3].map(path))
  })

  it("#given notes that each hold the start of the next longer one #when each is cut to the next #then all are restored and a valid note is kept", async () => {
    const sizes = [1200, 500, 200, 80]
    const path = (index: number) => `reference/n${index}.md`
    const notes = Object.fromEntries(sizes.map((size, index) => [path(index), note(facts(0, size))]))
    const { worktree } = await fixture(note(["- one"]), notes)
    const cut = sizes.map((_, index) => [path(index), note(facts(0, sizes[index + 1] ?? 1))])
    await commit(worktree.dir, { ...Object.fromEntries(cut), [OTHER]: note(["learned"]) })

    const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec)

    expect(result).toMatchObject({ status: "valid", changedPaths: [OTHER] })
    expect("dropped" in result && result.dropped?.map((entry) => entry.path).sort()).toEqual(Object.keys(notes))
  })

  it("#given a submodule link where a note is written #when validated #then the note is kept", async () => {
    const { worktree } = await fixture(note(["- one"]))
    const git = async (...argv: string[]) => {
      const done = await worktree.exec.run(argv, { cwd: worktree.dir, timeoutMs: 30_000 })
      if (done.code !== 0) throw new Error(done.stderr)
      return done.stdout.trim()
    }
    const save = [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.com",
      "commit",
      "--no-verify",
      "-qm",
      "x",
    ]
    await git("update-index", "--add", "--cacheinfo", `160000,${worktree.baseSha},${OTHER}`)
    await git(...save)
    const base = await git("rev-parse", "HEAD")
    await git("rm", "-q", "--cached", OTHER)
    await mkdir(dirname(join(worktree.dir, OTHER)), { recursive: true })
    await writeFile(join(worktree.dir, OTHER), note(["learned"]))
    await git("add", "--", OTHER)
    await git(...save)

    const result = await validateCompletion(worktree, base, worktree.exec)

    expect(result).toMatchObject({ status: "valid", changedPaths: [OTHER] })
  })

  it("#given git cannot read the old ledger #when the run rewrote it #then the run fails instead of passing", async () => {
    const { worktree } = await fixture(note(facts(0, 300)))
    await commit(worktree.dir, { [LEDGER]: note(["- short"]) })
    const unreadable: typeof worktree.exec = {
      run: async (argv, options) =>
        argv.includes(`${worktree.baseSha}:${LEDGER}`)
          ? { code: 128, stdout: "", stderr: "fatal: unable to read blob" }
          : worktree.exec.run(argv, options),
    }

    const result = await validateCompletion(worktree, worktree.baseSha, unreadable)

    expect(result).toMatchObject({ status: "failed", detail: "fatal: unable to read blob" })
  })

  it("#given a dream run #when its summary loses all 300 reference lines #then the entire ledger returns", async () => {
    const { worktree } = await fixture(note(facts(0, 300)))
    await commit(worktree.dir, { [LEDGER]: note(["- 2026-12: summary"]) })

    const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec, { kind: "dream" })

    expect(result).toMatchObject({
      status: "no_changes",
      changedPaths: [],
      dropped: [{ path: LEDGER, reason: expect.stringContaining("300 of 300") }],
    })
    if (result.status !== "no_changes") throw new Error("expected the base tree")
    expect(result.tipSha).toBe(worktree.baseSha)
    expect(await readFile(join(worktree.parent.dir, LEDGER), "utf8")).toBe(note(facts(0, 300)))
    expect(await readFile(join(worktree.dir, LEDGER), "utf8")).toBe(note(["- 2026-12: summary"]))
  })

  for (const { name, before, after } of [
    {
      name: "repeated lines are merged",
      before: [...facts(0, 60), ...facts(0, 60), ...facts(0, 60)],
      after: { [LEDGER]: facts(0, 60) },
    },
    {
      name: "most lines move to another note",
      before: facts(0, 300),
      after: { [LEDGER]: facts(0, 20), [OTHER]: facts(20, 300) },
    },
    {
      name: "most lines are reworded",
      before: facts(0, 300),
      after: { [LEDGER]: facts(0, 300).map((fact, index) => (index < 200 ? `${fact} (confirmed)` : fact)) },
    },
    { name: "a short note is rewritten", before: facts(0, 40), after: { [LEDGER]: ["- merged"] } },
  ]) {
    it(`#given a cleanup where ${name} #when validated #then it is kept`, async () => {
      const { worktree } = await fixture(note(before))
      await commit(worktree.dir, Object.fromEntries(Object.entries(after).map(([path, lines]) => [path, note(lines)])))

      const result = await validateCompletion(worktree, worktree.baseSha, worktree.exec)

      expect(result).toMatchObject({ status: "valid" })
      expect(result).not.toHaveProperty("dropped")
      for (const [path, lines] of Object.entries(after)) {
        expect(await readFile(join(worktree.dir, path), "utf8")).toBe(note(lines))
      }
    })
  }

  for (const { name, rewrite, outcome } of [
    { name: "merges lines above it", rewrite: ["- merged", ...facts(40, 300)], outcome: "merged" },
    { name: "rewrites the end of the note", rewrite: [...facts(0, 280), "- merged"], outcome: "merge_conflict" },
  ] as const) {
    it(`#given a line appended to the ledger during the run #when the run ${name} #then the new line survives`, async () => {
      const { parentDir, worktree } = await fixture(note(facts(0, 300)))
      await commit(worktree.dir, { [LEDGER]: note(rewrite) })
      const appended = "- [2026-12-24] added while the run was working"
      await commit(parentDir, { [LEDGER]: note([...facts(0, 300), appended]) })

      const validated = await validateCompletion(worktree, worktree.baseSha, worktree.exec)
      if (validated.status !== "valid") throw new Error(`expected a valid run: ${validated.status}`)
      const result = await integrateValidatedReflection(worktree, {
        mode: "auto",
        runId: "run-1",
        summary: "cleanup",
        validated,
        withWriterLock: (operation) => operation(),
      })

      expect(result.outcome).toBe(outcome)
      expect(await readFile(join(parentDir, LEDGER), "utf8")).toContain(`${appended}\n`)
    })
  }
})
