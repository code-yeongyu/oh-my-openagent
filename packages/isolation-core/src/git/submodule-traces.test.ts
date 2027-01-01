import { expect, test } from "bun:test"
import { cp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { git, repo } from "../backends/git-fixture"
import { RcopyBackend } from "../backends/rcopy"
import { cleanupIsolation, ensureIsolation } from "../ensure"
import { captureBaseline, withSubmoduleStates } from "./baseline"
import { captureDeltaPatch } from "./delta"

const identity = ["-c", "user.name=Child", "-c", "user.email=child@example.invalid"]

async function isolatedCopy(prepare: (sub: string) => Promise<void> = async () => {}) {
  const parent = await repo()
  const source = await repo()
  await git(parent.repoRoot, "-c", "protocol.file.allow=always", "submodule", "add", source.repoRoot, "sub")
  await git(parent.repoRoot, "commit", "-m", "submodule")
  const copy = join(parent.root, "child")
  await cp(parent.repoRoot, copy, { recursive: true })
  await prepare(join(copy, "sub"))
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
test("git does not pack a child's commit on its own", async () => {
  const { sub, omitted } = await isolatedCopy(async (dir) => {
    // Two packs are over this limit, so git's next automatic run would pack everything.
    for (const setting of [
      ["gc.auto", "1"],
      ["gc.autoPackLimit", "1"],
      ["gc.autoDetach", "false"],
    ])
      await git(dir, "config", ...setting)
    await git(dir, "config", "core.logAllRefUpdates", "false")
    await rm(join(await git(dir, "rev-parse", "--absolute-git-dir"), "logs"), { recursive: true })
    await git(dir, "repack")
    await git(dir, ...identity, "commit", "--allow-empty", "-m", "before the child")
    await git(dir, "repack")
  })
  const start = await git(sub, "rev-parse", "HEAD")
  await git(sub, "switch", "--detach")
  commitLongAgo(sub)
  await git(sub, "tag", "keep")
  await git(sub, "switch", "--detach", start)
  await git(sub, "gc", "--auto")
  expect(await omitted()).toEqual(["sub"])
})
for (const linked of [false, true])
  test(`no setting reaches the user's repository${linked ? " from a linked worktree" : ""}`, async () => {
    const parent = await repo()
    const allow = ["-c", "protocol.file.allow=always"]
    await git(parent.repoRoot, ...allow, "submodule", "add", (await repo()).repoRoot, "sub")
    await git(parent.repoRoot, "commit", "-m", "submodule")
    const root = linked ? join(parent.root, "linked") : parent.repoRoot
    if (linked) {
      await git(parent.repoRoot, "worktree", "add", "--detach", root)
      await git(root, ...allow, "submodule", "update", "--init")
    }
    const configs = async () => {
      const found = new Map<string, string>()
      for (const name of await readdir(join(parent.repoRoot, ".git"), { recursive: true }))
        if (/^config(\.worktree)?$/.test(basename(name))) {
          found.set(name, await readFile(join(parent.repoRoot, ".git", name), "utf8"))
        }
      return found
    }
    const before = await configs()
    expect(before.size).toBeGreaterThan(1)
    const backends = [new RcopyBackend()]
    const handle = await ensureIsolation({
      repoRoot: root,
      id: "t",
      preferred: "rcopy",
      backends,
      homeDir: parent.homeDir,
    })
    await withSubmoduleStates(await captureBaseline(root), handle.mergedDir)
    expect(await git(join(handle.mergedDir, "sub"), "config", "fetch.unpackLimit")).toBe("1")
    expect(await configs()).toEqual(before)
    await cleanupIsolation(handle)
    expect(await configs()).toEqual(before)
  })
test("a tagged commit is noticed after the child packs the submodule by hand", async () => {
  const { sub, omitted } = await isolatedCopy()
  await git(sub, "switch", "--detach")
  await git(sub, ...identity, "commit", "--allow-empty", "-m", "child")
  await git(sub, "tag", "keep")
  await git(sub, "switch", "--detach", "HEAD~1")
  await git(sub, "reflog", "expire", "--expire=now", "--all")
  await git(sub, "gc", "--prune=now")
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
  expect(await omitted()).toEqual(["outside", "sub"])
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
