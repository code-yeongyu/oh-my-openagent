import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { git, repo } from "../backends/git-fixture"
import { RcopyBackend } from "../backends/rcopy"
import { cleanupIsolation, ensureIsolation } from "../ensure"
import { captureBaseline, withSubmoduleStates } from "../git/baseline"
import { mergeIsolatedChanges } from "./index"

const identity = ["-c", "user.name=Child", "-c", "user.email=child@example.invalid"]
// The Windows default, autocrlf=true, would rewrite the text these tests compare. A submodule does not take over the
// setting of the repository around it.
const submodule = (into: string, ...args: string[]) =>
  git(into, "-c", "protocol.file.allow=always", "-c", "core.autocrlf=false", "submodule", ...args)
const keepText = (dir: string) => git(dir, "config", "core.autocrlf", "false")
const add = async (into: string, from: string, path: string) => {
  await submodule(into, "add", from, path)
  await keepText(join(into, path))
}

async function detachedCommit(dir: string): Promise<void> {
  await git(dir, "switch", "--detach")
  await git(dir, ...identity, "commit", "--allow-empty", "-m", "user")
}

/** A child in a plain copy of a repository with `libs/a`, which holds a submodule `inner`, and `libs/b`. */
async function child(prepare: (repoRoot: string) => Promise<unknown> = async () => {}) {
  const parent = await repo()
  const a = await repo()
  await add(a.repoRoot, (await repo()).repoRoot, "inner")
  await git(a.repoRoot, "commit", "-m", "inner")
  await add(parent.repoRoot, a.repoRoot, "libs/a")
  await add(parent.repoRoot, (await repo()).repoRoot, "libs/b")
  await git(parent.repoRoot, "commit", "-m", "submodules")
  await submodule(parent.repoRoot, "update", "--init", "--recursive")
  await keepText(join(parent.repoRoot, "libs/a/inner"))
  await writeFile(join(parent.repoRoot, "libs/b/wip"), "the user's\n")
  await prepare(parent.repoRoot)
  const captured = await captureBaseline(parent.repoRoot)
  const homeDir = join(parent.root, "home")
  const backends = [new RcopyBackend()]
  const handle = await ensureIsolation({ repoRoot: parent.repoRoot, id: "test", preferred: "rcopy", backends, homeDir })
  const baseline = await withSubmoduleStates(captured, handle.mergedDir)
  const merge = async (mode: "patch" | "branch" = "patch") => {
    const artifactsDir = join(parent.root, "artifacts")
    const options = { repoRoot: parent.repoRoot, isolationDir: handle.mergedDir, id: "test", apply: true }
    const result = await mergeIsolatedChanges({ ...options, baseline, artifactsDir, mode })
    await cleanupIsolation(handle)
    return result
  }
  const inParent = (path: string) => readFile(join(parent.repoRoot, path), "utf8")
  return { repoRoot: parent.repoRoot, copy: handle.mergedDir, merge, inParent }
}

for (const mode of ["patch", "branch"] as const)
  test(`edits at two submodule levels come back next to the user's own (${mode} mode)`, async () => {
    const f = await child()
    expect(await readFile(join(f.copy, "libs/b/wip"), "utf8")).toBe("the user's\n")
    await writeFile(join(f.copy, "libs/b/tracked"), "child\n")
    await writeFile(join(f.copy, "libs/a/inner/new file"), "child\n")
    const result = await f.merge(mode)
    expect(result).toMatchObject({ kind: "applied", changes_applied: true, files_changed: 2 })
    expect(result.omitted_submodules).toBeUndefined()
    expect(await f.inParent("libs/b/tracked")).toBe("child\n")
    expect(await f.inParent("libs/a/inner/new file")).toBe("child\n")
    expect(await f.inParent("libs/b/wip")).toBe("the user's\n")
    expect(await git(join(f.repoRoot, "libs/b"), "worktree", "list", "--porcelain")).not.toContain(f.copy)
  })
test("a commit inside a submodule comes back as that commit, with later edits on top", async () => {
  const f = await child()
  const copy = join(f.copy, "libs/b")
  await writeFile(join(copy, "tracked"), "committed\n")
  await git(copy, ...identity, "commit", "-am", "child work")
  const commit = await git(copy, "rev-parse", "HEAD")
  await writeFile(join(copy, "later"), "uncommitted\n")
  expect((await f.merge()).omitted_submodules).toBeUndefined()
  const target = join(f.repoRoot, "libs/b")
  expect(await git(target, "rev-parse", "HEAD")).toBe(commit)
  expect(await git(target, "status", "--porcelain")).toBe("?? later\n?? wip")
  expect(await git(f.repoRoot, "diff", "--submodule=short", "--", "libs/b")).toContain(`+Subproject commit ${commit}`)
})
test("an amended commit comes back without a report about the one it replaced", async () => {
  const f = await child()
  const copy = join(f.copy, "libs/b")
  for (const amend of [[], ["--amend"], ["--amend"]]) {
    await writeFile(join(copy, "tracked"), `child ${amend.length}\n`)
    await git(copy, ...identity, "commit", "--allow-empty", "-am", "child", ...amend)
  }
  const commit = await git(copy, "rev-parse", "HEAD")
  expect((await f.merge()).omitted_submodules).toBeUndefined()
  expect(await git(join(f.repoRoot, "libs/b"), "rev-parse", "HEAD")).toBe(commit)
})
test("a commit the child dropped after an amend is still named", async () => {
  const f = await child()
  const copy = join(f.copy, "libs/b")
  await git(copy, ...identity, "commit", "--allow-empty", "-m", "one")
  await git(copy, ...identity, "commit", "--allow-empty", "--amend", "-m", "one, amended")
  await git(copy, ...identity, "commit", "--allow-empty", "-m", "two")
  await git(copy, "reset", "--hard", "HEAD~1")
  expect((await f.merge()).omitted_submodules).toEqual(["libs/b"])
})
test("a repository the child makes inside a submodule is not lost", async () => {
  const f = await child()
  const own = join(f.copy, "libs/a/own")
  await mkdir(own)
  await git(own, "init")
  await writeFile(join(own, "work"), "child\n")
  await writeFile(join(f.copy, "libs/a/tracked"), "child\n")
  expect(await f.merge()).toMatchObject({ kind: "applied", omitted_submodules: ["libs/a"] })
  expect(await f.inParent("libs/a/tracked")).toBe("child\n")
})
test("a stash the child leaves is named, and what it has checked out still comes back", async () => {
  const f = await child()
  const copy = join(f.copy, "libs/a")
  await writeFile(join(copy, "tracked"), "stashed\n")
  await git(copy, ...identity, "stash")
  await writeFile(join(copy, "tracked"), "child\n")
  expect(await f.merge()).toMatchObject({ kind: "applied", omitted_submodules: ["libs/a"] })
  expect(await f.inParent("libs/a/tracked")).toBe("child\n")
})
test("an edit that conflicts with the user's is named and the other submodule still comes back", async () => {
  const f = await child()
  await writeFile(join(f.copy, "libs/a/tracked"), "child\n")
  await writeFile(join(f.copy, "libs/b/tracked"), "child\n")
  await writeFile(join(f.repoRoot, "libs/b/tracked"), "the user, meanwhile\n")
  const result = await f.merge()
  expect(result).toMatchObject({ kind: "applied", omitted_submodules: ["libs/b"] })
  expect(await f.inParent("libs/a/tracked")).toBe("child\n")
  expect(await f.inParent("libs/b/tracked")).toBe("the user, meanwhile\n")
})
test("a commit in a submodule comes back in branch mode with the pointer the child committed", async () => {
  const f = await child()
  await rm(join(f.repoRoot, "libs/b/wip"))
  const copy = join(f.copy, "libs/b")
  await git(copy, ...identity, "commit", "--allow-empty", "-m", "child")
  const commit = await git(copy, "rev-parse", "HEAD")
  await writeFile(join(f.copy, "tracked"), "child\n")
  await git(f.copy, ...identity, "commit", "-am", "pointer and file")
  expect(await f.merge("branch")).toMatchObject({ kind: "branch-merged", changes_applied: true })
  expect(await f.inParent("tracked")).toBe("child\n")
  expect(await git(join(f.repoRoot, "libs/b"), "rev-parse", "HEAD")).toBe(commit)
  expect(await git(f.repoRoot, "rev-parse", "HEAD:libs/b")).toBe(commit)
})
test("a commit of the user's that no branch holds is not left behind when the child goes back", async () => {
  const f = await child((repoRoot) => detachedCommit(join(repoRoot, "libs/b")))
  await git(join(f.copy, "libs/b"), "reset", "--hard", "HEAD~1")
  const target = join(f.repoRoot, "libs/b")
  const before = await git(target, "rev-parse", "HEAD")
  expect(await f.merge()).toMatchObject({ omitted_submodules: ["libs/b"] })
  expect(await git(target, "rev-parse", "HEAD")).toBe(before)
})
for (const [obstacle, place] of [
  ["a rebase the user has not finished", (gitDir: string) => mkdir(join(gitDir, "rebase-merge"))],
  ["a locked index", (gitDir: string) => writeFile(join(gitDir, "index.lock"), "")],
] as const)
  test(`${obstacle} leaves the submodule as it was`, async () => {
    const f = await child()
    const copy = join(f.copy, "libs/b")
    await writeFile(join(copy, "tracked"), "child\n")
    await git(copy, ...identity, "commit", "-am", "child")
    const target = join(f.repoRoot, "libs/b")
    const before = await git(target, "rev-parse", "HEAD")
    await place(await git(target, "rev-parse", "--absolute-git-dir"))
    expect(await f.merge()).toMatchObject({ omitted_submodules: ["libs/b"] })
    expect(await git(target, "rev-parse", "HEAD")).toBe(before)
    expect(await f.inParent("libs/b/tracked")).toBe("base\n")
  })
test("a submodule that cannot be copied stays empty and the child starts with the others", async () => {
  const f = await child((repoRoot) => git(join(repoRoot, "libs/b"), "symbolic-ref", "HEAD", "refs/heads/unborn"))
  expect(await readdir(join(f.copy, "libs/b"))).toEqual([])
  expect(await readFile(join(f.copy, "libs/a/tracked"), "utf8")).toBe("base\n")
  expect(await git(join(f.repoRoot, "libs/b"), "worktree", "list", "--porcelain")).not.toContain(f.copy)
})
test("a child's commit never moves a submodule the user has committed to or staged in", async () => {
  const f = await child()
  for (const path of ["libs/a", "libs/b"])
    await git(join(f.copy, path), ...identity, "commit", "--allow-empty", "-m", "child")
  await git(join(f.repoRoot, "libs/a"), ...identity, "commit", "--allow-empty", "-m", "user")
  await git(join(f.repoRoot, "libs/b"), "add", "wip")
  const heads = () => Promise.all(["libs/a", "libs/b"].map((path) => git(join(f.repoRoot, path), "rev-parse", "HEAD")))
  const before = await heads()
  expect(await f.merge()).toMatchObject({ changes_applied: false, omitted_submodules: ["libs/a", "libs/b"] })
  expect(await heads()).toEqual(before)
  expect(await git(join(f.repoRoot, "libs/b"), "status", "--porcelain")).toBe("A  wip")
})
