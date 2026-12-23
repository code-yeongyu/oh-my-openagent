import { expect, test } from "bun:test"
import { cp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { git, repo } from "../backends/git-fixture"
import { captureBaseline, withSubmoduleStates } from "./baseline"
import { captureDeltaPatch } from "./delta"

const identity = ["-c", "user.name=Child", "-c", "user.email=child@example.invalid"]

async function isolatedCopy() {
  const parent = await repo()
  const source = await repo()
  await git(parent.repoRoot, "-c", "protocol.file.allow=always", "submodule", "add", source.repoRoot, "sub")
  await git(parent.repoRoot, "commit", "-m", "submodule")
  const copy = join(parent.root, "child")
  await cp(parent.repoRoot, copy, { recursive: true })
  const baseline = await withSubmoduleStates(await captureBaseline(parent.repoRoot), copy)
  const omitted = async () => (await captureDeltaPatch(copy, baseline)).omittedSubmodules
  return { root: parent.root, source: source.repoRoot, copy, baseline, sub: join(copy, "sub"), omitted }
}

const OLD = { GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" }
function commitLongAgo(cwd: string): void {
  const args = [...identity, "commit", "--allow-empty", "-m", "long ago"]
  expect(Bun.spawnSync(["git", ...args], { cwd, env: { ...process.env, ...OLD } }).exitCode).toBe(0)
}

for (const [holder, hold] of [
  ["a tag", ["tag", "keep"]],
  ["a remote-tracking ref the child wrote", ["update-ref", "refs/remotes/origin/x", "HEAD"]],
] as const)
  for (const removed of [false, true])
    test(`a backdated commit held only by ${holder} is noticed${removed ? " after the checkout is removed" : ""}`, async () => {
      const { copy, sub, omitted } = await isolatedCopy()
      // Without the setting git starts no reflog, but it goes on writing to one that exists.
      await git(sub, "config", "core.logAllRefUpdates", "false")
      await rm(join(await git(sub, "rev-parse", "--absolute-git-dir"), "logs"), { recursive: true })
      await git(sub, "switch", "--detach")
      const start = await git(sub, "rev-parse", "HEAD")
      commitLongAgo(sub)
      await git(sub, ...hold)
      await git(sub, "switch", "--detach", start)
      if (removed) await git(copy, "submodule", "deinit", "--force", "sub")
      expect(await omitted()).toEqual(["sub"])
    })
test("a tag on a plain file is noticed", async () => {
  const { sub, omitted } = await isolatedCopy()
  await writeFile(join(sub, "note"), "child\n")
  await git(sub, "tag", "note", await git(sub, "hash-object", "-w", "note"))
  await rm(join(sub, "note"))
  expect(await omitted()).toEqual(["sub"])
})
test("stashing and restoring work leaves only the edit", async () => {
  const { copy, baseline, sub } = await isolatedCopy()
  await writeFile(join(sub, "tracked"), "child\n")
  await git(sub, ...identity, "stash")
  await git(sub, "stash", "pop")
  const delta = await captureDeltaPatch(copy, baseline)
  expect(delta.submoduleChanges.map((change) => change.path)).toEqual(["sub"])
  expect(delta.omittedSubmodules).toEqual([])
})
test("a worktree added from a submodule is noticed", async () => {
  const { root, sub, omitted } = await isolatedCopy()
  await git(sub, "worktree", "add", "--detach", join(root, "child/outside"))
  await writeFile(join(root, "child/outside/tracked"), "child\n")
  expect(await omitted()).toEqual(["sub"])
})
test("fetching new tags and branches is not a child's work", async () => {
  const { source, sub, omitted } = await isolatedCopy()
  commitLongAgo(source)
  await git(source, "branch", "new")
  await git(source, "tag", "v1")
  await git(sub, "-c", "protocol.file.allow=always", "fetch", "--tags", "origin")
  expect(await git(sub, "tag")).toBe("v1")
  expect(await omitted()).toEqual([])
})
