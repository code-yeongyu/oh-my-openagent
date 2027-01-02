import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitMemoryRepo, createNodeGitExec } from "../git"
import { disableFixtureAutoMaintenance } from "../git/test-repo-config.test-support"
import { validateCompletion } from "./completion-validation"
import { integrateValidatedReflection, probeReflectionIntegration } from "./worktree-integration"
import { createReflectionWorktree } from "./worktree"
import { removeTree } from "../../../../test-support/remove-tree"

// omo #12075: facts extraction and memory saves commit to the parent while a reflection run works in its own
// worktree, so the finalize merge meets a change to a note the run changed too.

const roots: string[] = []
const exec = createNodeGitExec()
setDefaultTimeout(process.platform === "win32" ? 30_000 : 10_000)

const HEADER = "---\ndescription: Release notes\n---\n"

async function git(cwd: string, argv: readonly string[]) {
  return exec.run(argv, { cwd, timeoutMs: 30_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })
}

async function commitIn(dir: string, path: string, content: string) {
  await writeFile(join(dir, path), content)
  await new GitMemoryRepo({ dir, agentId: "agent-one" }).commitWrite([path], "write", {
    agentId: "agent-one",
    authorName: "Writer",
  })
}

/** Both sides start from `base`; the run is validated before the parent moves, as in a real finalize. */
async function integrateAfterParentMoved(input: {
  kind: "reflection" | "dream"
  path: string
  base: string
  run: string
  parent: string
}) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "reflection-concurrent-write-")))
  roots.push(root)
  const parentDir = join(root, "memory")
  const repo = new GitMemoryRepo({ dir: parentDir, agentId: "agent-one" })
  await repo.init({ seedFiles: [{ relativePath: input.path, content: input.base }] })
  disableFixtureAutoMaintenance(parentDir)
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await commitIn(worktree.dir, input.path, input.run)
  const validated = await validateCompletion(worktree, worktree.baseSha, worktree.exec, { kind: input.kind })
  if (validated.status !== "valid") throw new Error(`expected a valid reflection, got ${validated.status}`)
  await commitIn(parentDir, input.path, input.parent)
  const parentHead = (await git(parentDir, ["rev-parse", "HEAD"])).stdout.trim()
  const result = await integrateValidatedReflection(worktree, {
    mode: "auto",
    runId: "run-1",
    summary: "reflect run-1",
    validated,
    withWriterLock: (operation) => operation(),
  })
  return {
    result,
    tipSha: validated.tipSha,
    parentHead,
    probe: () =>
      probeReflectionIntegration(worktree, { mode: "auto", runId: "run-1", validatedTipSha: validated.tipSha }),
    note: await readFile(join(parentDir, input.path), "utf8"),
    status: (await git(parentDir, ["status", "--porcelain"])).stdout,
    parents: (await git(parentDir, ["show", "-s", "--format=%P", "HEAD"])).stdout.trim(),
    head: (await git(parentDir, ["rev-parse", "HEAD"])).stdout.trim(),
  }
}

/** Several notes: `run` and `parent` commit their own changes to the same start. */
async function integrateNotes(
  seed: Readonly<Record<string, string>>,
  run: (dir: string) => Promise<void>,
  parent: (dir: string) => Promise<void>,
) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "reflection-concurrent-write-")))
  roots.push(root)
  const parentDir = join(root, "memory")
  const repo = new GitMemoryRepo({ dir: parentDir, agentId: "agent-one" })
  await repo.init({ seedFiles: Object.entries(seed).map(([relativePath, content]) => ({ relativePath, content })) })
  disableFixtureAutoMaintenance(parentDir)
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await run(worktree.dir)
  const validated = await validateCompletion(worktree, worktree.baseSha, worktree.exec, { kind: "reflection" })
  if (validated.status !== "valid") throw new Error(`expected a valid reflection, got ${validated.status}`)
  await parent(parentDir)
  const head = async () => (await git(parentDir, ["rev-parse", "HEAD"])).stdout.trim()
  const parentHead = await head()
  const result = await integrateValidatedReflection(worktree, {
    mode: "auto",
    runId: "run-1",
    summary: "reflect run-1",
    validated,
    withWriterLock: (operation) => operation(),
  })
  const leftovers = async () =>
    (await readdir(join(parentDir, ".git"))).filter((name) => name.startsWith("omo-reflection-merge-"))
  return { result, parentHead, head, leftovers }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTree(root, { maxRetries: 10, retryDelay: 200 })))
})

describe("reflection integration after a concurrent write to the same note (#12075)", () => {
  it("#given both sides appended #when integrating #then both appends land and the merge carries the run's receipt", async () => {
    const base = `${HEADER}- base fact\n`

    const merged = await integrateAfterParentMoved({
      kind: "reflection",
      path: "notes/releases.md",
      base,
      run: `${base}- run fact\n`,
      parent: `${base}- parent fact\n`,
    })

    expect(merged.result).toEqual({ outcome: "merged", integrationSha: merged.head })
    expect(merged.note).toBe(`${base}- parent fact\n- run fact\n`)
    expect(merged.status).toBe("")
    expect(merged.parents).toBe(`${merged.parentHead} ${merged.tipSha}`)
    expect(await merged.probe()).toEqual({ status: "integrated", evidence: "receipt", integrationSha: merged.head })
  })

  it("#given a reflection rewrote the line the parent appended after #when integrating #then the rewrite and the append both land", async () => {
    // A note can hold conflict markers of its own; they are content, not a conflict of this merge.
    const start = `${HEADER}<<<<<<< old\n=======\n>>>>>>> old\n`

    const merged = await integrateAfterParentMoved({
      kind: "reflection",
      path: "notes/releases.md",
      base: `${start}- first fact\n- last fact\n`,
      run: `${start}- first fact\n- last fact, corrected\n`,
      parent: `${start}- first fact\n- last fact\n- parent fact\n`,
    })

    expect(merged.result.outcome).toBe("merged")
    expect(merged.note).toBe(`${start}- first fact\n- last fact, corrected\n- parent fact\n`)
    expect(merged.status).toBe("")
  })

  it("#given a dream added a line to a facts note #when a facts extraction appended to it meanwhile #then the dream is left for a later one, not merged around the new line", async () => {
    const base = `${HEADER}- base fact\n`

    const merged = await integrateAfterParentMoved({
      kind: "dream",
      path: "notes/facts/2026-11.md",
      base,
      run: `${base}- dream fact\n`,
      parent: `${base}- parent fact\n`,
    })

    expect(merged.result).toEqual({ outcome: "no_changes", reason: "outdated_dream" })
    expect(merged.note).toBe(`${base}- parent fact\n`)
  })

  it("#given one note that resolves and one that both sides rewrote #when integrating #then nothing lands and both are named", async () => {
    const both = await integrateNotes(
      { "a.md": `${HEADER}- base\n`, "b.md": `${HEADER}- base\n` },
      async (dir) => {
        await commitIn(dir, "a.md", `${HEADER}- base\n- run\n`)
        await commitIn(dir, "b.md", `${HEADER}- rewritten by the run\n`)
      },
      async (dir) => {
        await commitIn(dir, "a.md", `${HEADER}- base\n- parent\n`)
        await commitIn(dir, "b.md", `${HEADER}- rewritten by the parent\n`)
      },
    )

    expect(both.result).toEqual({ outcome: "merge_conflict", detail: "Merge conflict in a.md, b.md" })
    expect(await both.head()).toBe(both.parentHead)
    expect(await both.leftovers()).toEqual([])
  })

  it("#given a note that resolves beside a folder the parent split in two #when the run added a note to that folder #then it stays a conflict", async () => {
    const old = (name: string) => `${HEADER}- a line of ${name} that stays the same\n- and another one\n`
    const split = await integrateNotes(
      { "a.md": `${HEADER}- base\n`, "notes/old/one.md": old("one"), "notes/old/two.md": old("two") },
      async (dir) => {
        await commitIn(dir, "a.md", `${HEADER}- base\n- run\n`)
        await mkdir(join(dir, "notes/old"), { recursive: true })
        await commitIn(dir, "notes/old/three.md", old("three"))
      },
      async (dir) => {
        await commitIn(dir, "a.md", `${HEADER}- base\n- parent\n`)
        // Git reports this as a conflict about the folder, without an unmerged entry.
        for (const [name, folder] of [
          ["one.md", "notes/x"],
          ["two.md", "notes/y"],
        ] as const) {
          await mkdir(join(dir, folder), { recursive: true })
          await git(dir, ["mv", `notes/old/${name}`, `${folder}/${name}`])
        }
        await git(dir, ["commit", "-m", "split"])
      },
    )

    expect(split.result).toEqual({ outcome: "merge_conflict", detail: "Merge conflict in a.md" })
    expect(await split.head()).toBe(split.parentHead)
  })

  it.each([
    {
      name: "a note with CRLF line ends",
      base: `${HEADER}- base fact\n`.replaceAll("\n", "\r\n"),
      run: `${HEADER}- base fact\n- run fact\n`.replaceAll("\n", "\r\n"),
      parent: `${HEADER}- base fact\n- parent fact\n`.replaceAll("\n", "\r\n"),
      merged: `${HEADER}- base fact\n- parent fact\n- run fact\n`.replaceAll("\n", "\r\n"),
    },
    {
      name: "notes whose last line has no line end",
      base: `${HEADER}- base fact\n`,
      run: `${HEADER}- base fact\n- run fact`,
      parent: `${HEADER}- base fact\n- parent fact`,
      merged: `${HEADER}- base fact\n- parent fact\n- run fact\n`,
    },
  ])("#given $name #when both sides appended #then both appends land and no conflict marker does", async (sides) => {
    const result = await integrateAfterParentMoved({ kind: "reflection", path: "notes/releases.md", ...sides })

    expect(result.result.outcome).toBe("merged")
    expect(result.note).toBe(sides.merged)
    expect(result.status).toBe("")
  })

  it.each([
    {
      name: "both sides rewrote a last line that has no line end",
      base: `${HEADER}status: draft`,
      run: `${HEADER}status: drafted`,
      parent: `${HEADER}status: draft-final`,
    },
    {
      name: "both sides rewrote one line",
      base: `${HEADER}- a fact\n`,
      run: `${HEADER}- a fact, as the run saw it\n`,
      parent: `${HEADER}- a fact, as the parent saw it\n`,
    },
    {
      name: "both sides added the same frontmatter key",
      base: `${HEADER}- a fact\n`,
      run: "---\ndescription: Release notes\nexpires: 2026-12-01\n---\n- a fact\n",
      parent: "---\ndescription: Release notes\nexpires: 2027-01-01\n---\n- a fact\n",
    },
  ])(
    "#given $name #when integrating #then it stays a conflict that names the note and the parent is untouched",
    async (sides) => {
      const path = "notes/\uC0AC\uC2E4.md"

      const refused = await integrateAfterParentMoved({ kind: "reflection", path, ...sides })

      expect(refused.result).toEqual({ outcome: "merge_conflict", detail: `Merge conflict in ${path}` })
      expect(refused.note).toBe(sides.parent)
      expect(refused.status).toBe("")
      expect(refused.head).toBe(refused.parentHead)
    },
  )
})
