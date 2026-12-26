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
const omitted = async ({ copy, baseline }: Awaited<ReturnType<typeof isolatedCopy>>) =>
  (await captureDeltaPatch(copy, baseline)).omittedSubmodules

test("a child that leaves submodules alone names none, edits from before it ran included", async () => {
  const isolated = await isolatedCopy()
  await writeFile(join(isolated.copy, "tracked"), "child\n")
  expect(await omitted(isolated)).toEqual([])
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
  expect(await omitted(isolated)).toEqual([])
  await make(join(copy, "tools/own tool"))
  await make(join(copy, "committed"))
  await git(join(copy, "committed"), "add", ".")
  await git(join(copy, "committed"), ...identity, "commit", "-m", "child")
  expect(await omitted(isolated)).toEqual(["committed", "tools/own tool"])
})
test("a further edit to a file that was already edited is noticed", async () => {
  const isolated = await isolatedCopy()
  await writeFile(join(isolated.copy, "libs/b/tracked"), "edited by the child too\n")
  expect(await omitted(isolated)).toEqual(["libs/b"])
})
test("a commit inside a submodule and a new file in a submodule of a submodule are noticed", async () => {
  const isolated = await isolatedCopy()
  await git(join(isolated.copy, "libs/a"), ...identity, "commit", "--allow-empty", "-m", "child")
  await writeFile(join(isolated.copy, "libs/a/inner/new file"), "child\n")
  expect(await omitted(isolated)).toEqual(["libs/a", "libs/a/inner"])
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
    expect(await omitted(isolated)).toEqual(["libs/a"])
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
  expect(await omitted(isolated)).toEqual([])
  await writeFile(join(copy, "libs/a/inner/tracked"), "child\n")
  expect(await omitted(isolated)).toEqual(["libs/a/inner"])
})
test("a submodule pointer the child moves without touching the submodule is noticed", async () => {
  const isolated = await isolatedCopy()
  const other = await git(join(isolated.copy, "libs/b"), "rev-parse", "HEAD")
  await git(isolated.copy, "update-index", "--cacheinfo", `160000,${other},libs/a`)
  expect(await omitted(isolated)).toEqual(["libs/a"])
})
// Git itself reads neither mapping, so `git submodule` refuses these repositories.
for (const [damage, gitmodules] of [
  ["two paths under one name", '[submodule "x"]\n\tpath = libs/a\n\tpath = libs/b\n\turl = ./x\n'],
  [
    "a name git ignores",
    '[submodule "../x"]\n\tpath = libs/a\n\turl = ./x\n[submodule "b"]\n\tpath = libs/b\n\turl = ./b\n',
  ],
] as const)
  test(`a child's edit is noticed with a damaged .gitmodules: ${damage}`, async () => {
    const isolated = await isolatedCopy(gitmodules)
    await writeFile(join(isolated.copy, "libs/a/new"), "child\n")
    expect(await omitted(isolated)).toEqual(["libs/a"])
  })
