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
  return { root: parent.root, source: source.repoRoot, sub: join(copy, "sub"), omitted }
}

for (const [holder, hold] of [
  ["a tag", ["tag", "keep"]],
  ["a remote-tracking ref the child wrote", ["update-ref", "refs/remotes/origin/x", "HEAD"]],
] as const)
  test(`a commit held only by ${holder} is noticed without reflogs`, async () => {
    const { sub, omitted } = await isolatedCopy()
    // Without the setting git starts no reflog, but it goes on writing to one that exists.
    await git(sub, "config", "core.logAllRefUpdates", "false")
    await rm(join(await git(sub, "rev-parse", "--absolute-git-dir"), "logs"), { recursive: true })
    await git(sub, "switch", "--detach")
    const start = await git(sub, "rev-parse", "HEAD")
    await git(sub, ...identity, "commit", "--allow-empty", "-m", "child")
    await git(sub, ...hold)
    await git(sub, "switch", "--detach", start)
    expect(await omitted()).toEqual(["sub"])
  })
test("a worktree added from a submodule is noticed", async () => {
  const { root, sub, omitted } = await isolatedCopy()
  await git(sub, "worktree", "add", "--detach", join(root, "child/outside"))
  await writeFile(join(root, "child/outside/tracked"), "child\n")
  expect(await omitted()).toEqual(["sub"])
})
test("fetching older tags and branches is not a child's work", async () => {
  const { source, sub, omitted } = await isolatedCopy()
  const old = { GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" }
  const published = Bun.spawnSync(["git", "commit", "--allow-empty", "-m", "published"], {
    cwd: source,
    env: { ...process.env, ...old },
  })
  expect(published.exitCode).toBe(0)
  await git(source, "tag", "v1")
  await git(sub, "-c", "protocol.file.allow=always", "fetch", "--tags", "origin")
  expect(await git(sub, "tag")).toBe("v1")
  expect(await omitted()).toEqual([])
})
