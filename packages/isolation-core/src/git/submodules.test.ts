import { expect, test } from "bun:test"
import { cp, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { git, repo } from "../backends/git-fixture"
import { captureBaseline, withSubmoduleStates } from "./baseline"
import { captureDeltaPatch } from "./delta"

const add = (into: string, from: string, path: string) =>
  git(into, "-c", "protocol.file.allow=always", "submodule", "add", from, path)

/** A repository with `libs/a`, which holds a submodule `inner` of its own, and `libs/b`, already edited. */
async function isolatedCopy() {
  const parent = await repo()
  const a = await repo()
  await add(a.repoRoot, (await repo()).repoRoot, "inner")
  await git(a.repoRoot, "commit", "-m", "inner")
  await add(parent.repoRoot, a.repoRoot, "libs/a")
  await add(parent.repoRoot, (await repo()).repoRoot, "libs/b")
  await git(parent.repoRoot, "commit", "-m", "submodules")
  await git(parent.repoRoot, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive")
  await writeFile(join(parent.repoRoot, "libs/b/tracked"), "edited before the child ran\n")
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
test("a further edit to a file that was already edited is noticed", async () => {
  const isolated = await isolatedCopy()
  await writeFile(join(isolated.copy, "libs/b/tracked"), "edited by the child too\n")
  expect(await omitted(isolated)).toEqual(["libs/b"])
})
test("a commit inside a submodule and a new file in a submodule of a submodule are noticed", async () => {
  const isolated = await isolatedCopy()
  const identity = ["-c", "user.name=Child", "-c", "user.email=child@example.invalid"]
  await git(join(isolated.copy, "libs/a"), ...identity, "commit", "--allow-empty", "-m", "child")
  await writeFile(join(isolated.copy, "libs/a/inner/new file"), "child\n")
  expect(await omitted(isolated)).toEqual(["libs/a", "libs/a/inner"])
})
