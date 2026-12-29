import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createReflectionWorktree, GitMemoryRepo } from "@oh-my-opencode/memory-core"

import { commitReflectionChildEdits } from "./child-edits-commit"
import { CHILD_CONFINEMENT_LOADED_FILENAME } from "./child-write-confinement"

const roots: string[] = []
afterEach(async () => Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))))

/** The run directory of a child whose guard was in force. */
async function guardedRunDir(root: string): Promise<string> {
  await writeFile(join(root, CHILD_CONFINEMENT_LOADED_FILENAME), "")
  return root
}

/** What a reflection child leaves behind: one new note, not committed. */
async function commitNote(description: string) {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  await repo.init({
    seedFiles: [{ relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" }],
  })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await writeFile(join(worktree.dir, "system", "brief.md"), `---\ndescription: ${description}\n---\nlearned\n`)
  const result = await commitReflectionChildEdits(worktree, {
    runDir: await guardedRunDir(root),
    agentId: "agent-test",
    kind: "reflection",
    targetDoc: undefined,
  })
  const shown = await worktree.exec.run(["show", "HEAD:system/brief.md"], { cwd: worktree.dir, timeoutMs: 30_000 })
  return { result, committed: shown.stdout }
}

describe("a reflection child's edits (#17959)", () => {
  test("#given a description with an unquoted colon #when they are committed #then it is quoted and the run is kept", async () => {
    const { result, committed } = await commitNote("Release work (2026-12-24) - brief: step-1 objective")

    expect(result).toEqual({ status: "committed" })
    expect(committed).toBe('---\ndescription: "Release work (2026-12-24) - brief: step-1 objective"\n---\nlearned\n')
  })

  test("#given a description whose meaning is not clear #when they are committed #then it stays as the child wrote it", async () => {
    const { committed } = await commitNote('"brief": step 1')

    expect(committed).toBe('---\ndescription: "brief": step 1\n---\nlearned\n')
  })
})

describe("a commit message the child wrote into its worktree", () => {
  const older = "fix(reflection): an older run\n"

  /** Commits one new note next to what `files` leaves at the worktree root. Answers the subject and the committed files. */
  async function commitWith(files: Readonly<Record<string, string>>, options: { seed?: string; inRunDir?: string }) {
    const root = await mkdtemp(join(tmpdir(), "child-edits-"))
    roots.push(root)
    const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
    await repo.init({
      seedFiles: [
        { relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" },
        ...(options.seed === undefined ? [] : [{ relativePath: "commit-message.txt", content: options.seed }]),
      ],
    })
    const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
    await writeFile(join(worktree.dir, "system", "brief.md"), "---\ndescription: Brief\n---\nlearned\n")
    for (const [name, content] of Object.entries(files)) await writeFile(join(worktree.dir, name), content)
    if (options.inRunDir !== undefined) await writeFile(join(root, "commit-message.txt"), options.inRunDir)
    const result = await commitReflectionChildEdits(worktree, {
      runDir: await guardedRunDir(root),
      agentId: "agent-test",
      kind: "reflection",
      targetDoc: undefined,
    })
    expect(result).toEqual({ status: "committed" })
    const git = async (...argv: string[]) =>
      (await worktree.exec.run(argv, { cwd: worktree.dir, timeoutMs: 30_000 })).stdout.trim()
    return {
      subject: await git("log", "-1", "--format=%s"),
      changed: (await git("diff", "--name-status", "HEAD~1", "HEAD")).split("\n"),
    }
  }

  test.each(["commit-message.txt", "COMMIT_MESSAGE_PATH", "$COMMIT_MESSAGE_PATH"])(
    "#given the message in %s #when the edits are committed #then it is the commit's message and not a memory file",
    async (name) => {
      const { subject, changed } = await commitWith({ [name]: "feat(reflection): add the brief\n" }, {})

      expect(subject).toBe("feat(reflection): add the brief")
      expect(changed).toEqual(["A\tsystem/brief.md"])
    },
  )

  test("#given a message file an earlier run committed #when this run changes it #then the new text is the message and the file goes away", async () => {
    const { subject, changed } = await commitWith(
      { "commit-message.txt": "feat(reflection): add the brief\n" },
      { seed: older },
    )

    expect(subject).toBe("feat(reflection): add the brief")
    expect(changed).toEqual(["D\tcommit-message.txt", "A\tsystem/brief.md"])
  })

  test("#given a message file an earlier run committed #when this run leaves it alone #then its old text is not the message and the file goes away", async () => {
    const { subject, changed } = await commitWith({}, { seed: older })

    expect(subject).toBe("chore(reflection): update memory")
    expect(changed).toEqual(["D\tcommit-message.txt", "A\tsystem/brief.md"])
  })

  test("#given a message in both places #when the edits are committed #then the one at COMMIT_MESSAGE_PATH counts", async () => {
    const { subject, changed } = await commitWith(
      { "commit-message.txt": "feat(reflection): a draft\n" },
      { inRunDir: "feat(reflection): add the brief\n" },
    )

    expect(subject).toBe("feat(reflection): add the brief")
    expect(changed).toEqual(["A\tsystem/brief.md"])
  })
})

test("#given a child that empties a note and an own draft #when its edits are committed #then the note has its text back and no empty file lands (#16207)", async () => {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  const base = "---\ndescription: Base\n---\nbase\n"
  await repo.init({ seedFiles: [{ relativePath: "system/[base].md", content: base }] })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await writeFile(join(worktree.dir, "system", "[base].md"), "")
  await writeFile(join(worktree.dir, "system", "draft.md"), "")

  const result = await commitReflectionChildEdits(worktree, {
    runDir: await guardedRunDir(root),
    agentId: "agent-test",
    kind: "dream",
    targetDoc: undefined,
  })

  expect(result).toEqual({ status: "untouched" })
  expect(await readFile(join(worktree.dir, "system", "[base].md"), "utf8")).toBe(base)
  expect(existsSync(join(worktree.dir, "system", "draft.md"))).toBe(false)
})

test("#given a child whose guard was never in force #when its edits would be committed #then none is kept and the run fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "child-edits-"))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "agent-test" })
  await repo.init({ seedFiles: [{ relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" }] })
  const worktree = await createReflectionWorktree(repo, "run-1", join(root, "worktrees"))
  await writeFile(join(worktree.dir, "system", "brief.md"), "---\ndescription: Brief\n---\nlearned\n")

  const result = await commitReflectionChildEdits(worktree, {
    runDir: root,
    agentId: "agent-test",
    kind: "reflection",
    targetDoc: undefined,
  })

  expect(result.status).toBe("failed")
  const head = await worktree.exec.run(["rev-parse", "HEAD"], { cwd: worktree.dir, timeoutMs: 30_000 })
  expect(head.stdout.trim()).toBe(worktree.baseSha)
})
