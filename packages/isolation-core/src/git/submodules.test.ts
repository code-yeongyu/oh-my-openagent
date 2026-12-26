import { expect, test } from "bun:test"
import { cp, mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { git, repo } from "../backends/git-fixture"
import { captureBaseline, withSubmoduleStates } from "./baseline"
import { captureDeltaPatch } from "./delta"

const add = (into: string, from: string, path: string) =>
  git(into, "-c", "protocol.file.allow=always", "submodule", "add", from, path)

/** A repository with `libs/a`, which holds a submodule `inner` of its own, and `libs/b`, already edited. */
async function isolatedCopy(gitmodules?: string) {
  const parent = await repo()
  const a = await repo()
  await add(a.repoRoot, (await repo()).repoRoot, "inner")
  await git(a.repoRoot, "commit", "-m", "inner")
  await add(parent.repoRoot, a.repoRoot, "libs/a")
  await add(parent.repoRoot, (await repo()).repoRoot, "libs/b")
  await git(parent.repoRoot, "commit", "-m", "submodules")
  await git(parent.repoRoot, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive")
  await writeFile(join(parent.repoRoot, "libs/b/tracked"), "edited before the child ran\n")
  if (gitmodules !== undefined) await writeFile(join(parent.repoRoot, ".gitmodules"), gitmodules)
  const copy = join(parent.root, "child")
  await cp(parent.repoRoot, copy, { recursive: true })
  return { copy, baseline: await withSubmoduleStates(await captureBaseline(parent.repoRoot), copy) }
}
/** Every submodule the child changed, whether it can be carried back or not. */
const changed = async ({ copy, baseline }: Awaited<ReturnType<typeof isolatedCopy>>) => {
  const delta = await captureDeltaPatch(copy, baseline)
  return [...delta.submoduleChanges.map((change) => change.path), ...delta.omittedSubmodules].sort()
}

test("a child that leaves submodules alone names none, edits from before it ran included", async () => {
  const isolated = await isolatedCopy()
  await writeFile(join(isolated.copy, "tracked"), "child\n")
  expect(await changed(isolated)).toEqual([])
})
test("a repository the child makes itself is named, one in node_modules from before it ran is not", async () => {
  const parent = await repo()
  const make = async (dir: string) => {
    await mkdir(dir, { recursive: true })
    await git(dir, "init")
    await writeFile(join(dir, "work"), "child\n")
  }
  await make(join(parent.repoRoot, "node_modules/dependency"))
  const copy = join(parent.root, "child")
  await cp(parent.repoRoot, copy, { recursive: true })
  const isolated = { copy, baseline: await withSubmoduleStates(await captureBaseline(parent.repoRoot), copy) }
  expect(await changed(isolated)).toEqual([])
  await make(join(copy, "tools/own tool"))
  await make(join(copy, "committed"))
  await git(join(copy, "committed"), "add", ".")
  await git(join(copy, "committed"), ...identity, "commit", "-m", "child")
  expect(await changed(isolated)).toEqual(["committed", "tools/own tool"])
})
test("a repository that lay inside a nested one or a submodule before the child ran is named only once the child changes it", async () => {
  const parent = await repo()
  await add(parent.repoRoot, (await repo()).repoRoot, "sub")
  await git(parent.repoRoot, "commit", "-m", "submodule")
  for (const dir of ["inner", "inner/deep", "sub/deep"]) {
    await mkdir(join(parent.repoRoot, dir), { recursive: true })
    await git(join(parent.repoRoot, dir), "init")
    await writeFile(join(parent.repoRoot, dir, "file"), "user\n")
  }
  const copy = join(parent.root, "child")
  await cp(parent.repoRoot, copy, { recursive: true })
  const isolated = { copy, baseline: await withSubmoduleStates(await captureBaseline(parent.repoRoot), copy) }
  expect(await changed(isolated)).toEqual([])
  await writeFile(join(copy, "sub/tracked"), "child\n")
  expect((await captureDeltaPatch(copy, isolated.baseline)).omittedSubmodules).toEqual([])
  await writeFile(join(copy, "inner/deep/file"), "child\n")
  await writeFile(join(copy, "sub/deep/file"), "child\n")
  expect((await captureDeltaPatch(copy, isolated.baseline)).omittedSubmodules).toEqual(["inner/deep", "sub"])
})
test("work without a changed file is noticed in a repository inside a submodule and two levels down", async () => {
  const parent = await repo()
  await add(parent.repoRoot, (await repo()).repoRoot, "sub")
  await git(parent.repoRoot, "commit", "-m", "submodule")
  const inside = ["inner", "inner/deep", "inner/deep/deeper", "sub/deep"]
  for (const dir of inside) {
    await mkdir(join(parent.repoRoot, dir), { recursive: true })
    await git(join(parent.repoRoot, dir), "init")
    await writeFile(join(parent.repoRoot, dir, "file"), "user\n")
    await git(join(parent.repoRoot, dir), "add", "file")
    await git(join(parent.repoRoot, dir), ...identity, "commit", "-m", "user")
  }
  const copy = join(parent.root, "child")
  await cp(parent.repoRoot, copy, { recursive: true })
  const isolated = { copy, baseline: await withSubmoduleStates(await captureBaseline(parent.repoRoot), copy) }
  expect(await changed(isolated)).toEqual([])

  await writeFile(join(copy, "sub/deep/file"), "child\n")
  await git(join(copy, "sub/deep"), ...identity, "stash")
  const deeper = join(copy, "inner/deep/deeper")
  await git(deeper, "switch", "-c", "side")
  await git(deeper, ...identity, "commit", "--allow-empty", "-m", "child")
  await git(deeper, "switch", "-")

  expect(await changed(isolated)).toEqual(["inner/deep", "sub"])
})
test("a further edit to a file that was already edited is noticed", async () => {
  const isolated = await isolatedCopy()
  await writeFile(join(isolated.copy, "libs/b/tracked"), "edited by the child too\n")
  expect(await changed(isolated)).toEqual(["libs/b"])
})
test("a commit inside a submodule and a new file in a submodule of a submodule are noticed", async () => {
  const isolated = await isolatedCopy()
  await git(join(isolated.copy, "libs/a"), ...identity, "commit", "--allow-empty", "-m", "child")
  await writeFile(join(isolated.copy, "libs/a/inner/new file"), "child\n")
  expect(await changed(isolated)).toEqual(["libs/a", "libs/a/inner"])
})
const identity = ["-c", "user.name=Child", "-c", "user.email=child@example.invalid"]
for (const [where, park] of [
  [
    "on a side branch",
    [
      ["switch", "-c", "side"],
      [...identity, "commit", "-am", "child"],
      ["switch", "--detach", "HEAD~1"],
    ],
  ],
  ["in the stash", [[...identity, "stash"]]],
  [
    "on no branch at all",
    [
      ["switch", "--detach"],
      [...identity, "commit", "-am", "child"],
      ["switch", "--detach", "HEAD~1"],
    ],
  ],
] as const)
  test(`work the child parks ${where} is noticed`, async () => {
    const isolated = await isolatedCopy()
    const dir = join(isolated.copy, "libs/a")
    await writeFile(join(dir, "tracked"), "child\n")
    for (const args of park) await git(dir, ...args)
    expect(await git(dir, "status", "--porcelain")).toBe("")
    expect(await changed(isolated)).toEqual(["libs/a"])
  })
test("a commit is noticed after the child removes the checkout that made it", async () => {
  const isolated = await isolatedCopy()
  for (const path of ["libs/a", "libs/b"])
    await git(join(isolated.copy, path), ...identity, "commit", "--allow-empty", "-m", "child")
  await git(isolated.copy, "submodule", "deinit", "--force", "libs/a")
  await rm(join(isolated.copy, "libs/b"), { recursive: true })
  expect((await captureDeltaPatch(isolated.copy, isolated.baseline)).omittedSubmodules).toEqual(["libs/a", "libs/b"])
})
test("an edit to a file git was told to ignore is noticed", async () => {
  const isolated = await isolatedCopy()
  await git(join(isolated.copy, "libs/a"), "update-index", "--assume-unchanged", "tracked")
  await writeFile(join(isolated.copy, "libs/a/tracked"), "child\n")
  expect((await captureDeltaPatch(isolated.copy, isolated.baseline)).omittedSubmodules).toEqual(["libs/a"])
})
test("a submodule git cannot read is named and the child's other changes are still captured", async () => {
  const isolated = await isolatedCopy()
  await rm(join(isolated.copy, ".git/modules/libs/b"), { recursive: true })
  await writeFile(join(isolated.copy, "tracked"), "child\n")
  const delta = await captureDeltaPatch(isolated.copy, isolated.baseline)
  expect(delta.omittedSubmodules).toEqual(["libs/b"])
  expect(delta.rootPatch).toContain("+child")
})
test("checking submodules out is no change, and an edit after that is one", async () => {
  const { copy, baseline } = await isolatedCopy()
  await git(copy, "submodule", "deinit", "--force", "--all")
  const isolated = { copy, baseline: await withSubmoduleStates(baseline, copy) }
  await git(copy, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive")
  expect(await changed(isolated)).toEqual([])
  await writeFile(join(copy, "libs/a/inner/tracked"), "child\n")
  expect(await changed(isolated)).toEqual(["libs/a/inner"])
})
test("a submodule pointer the child moves without touching the submodule is noticed", async () => {
  const isolated = await isolatedCopy()
  const other = await git(join(isolated.copy, "libs/b"), "rev-parse", "HEAD")
  await git(isolated.copy, "update-index", "--cacheinfo", `160000,${other},libs/a`)
  // Nothing is checked out at that commit, so it cannot be carried back.
  expect((await captureDeltaPatch(isolated.copy, isolated.baseline)).omittedSubmodules).toEqual(["libs/a"])
})
test("two paths under one name in .gitmodules are refused, as git refuses them", async () => {
  const gitmodules = '[submodule "x"]\n\tpath = libs/a\n\tpath = libs/b\n\turl = ./x\n'
  await expect(isolatedCopy(gitmodules)).rejects.toThrow("no submodule mapping found in .gitmodules for path 'libs/a'")
})
// Git ignores such a name, so `git submodule` refuses this repository.
test("a child's edit is noticed when .gitmodules has a name git ignores", async () => {
  const ignored = '[submodule "../x"]\n\tpath = libs/a\n\turl = ./x\n'
  const isolated = await isolatedCopy(`${ignored}[submodule "b"]\n\tpath = libs/b\n\turl = ./b\n`)
  await writeFile(join(isolated.copy, "libs/a/new"), "child\n")
  expect(await changed(isolated)).toEqual(["libs/a"])
})
