import { expect, spyOn, test } from "bun:test"
import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixture } from "../test-fixture"
import { IsolationUnavailableError } from "../backend"
import { git, repo } from "./git-fixture"
import { runtime, type BackendRuntime } from "./runtime"
import { snapshotCheckout } from "./snapshot"

// `cp -l --parents` is GNU's; the only backend that takes a snapshot runs on Linux.
const linux = test.skipIf(process.platform !== "linux")
const shared = async (one: string, other: string) => (await stat(one)).ino === (await stat(other)).ino

async function innerRepo(path: string) {
  await mkdir(path, { recursive: true })
  await git(path, "init")
  await writeFile(join(path, "file"), "inner\n")
  await git(path, "add", ".")
  await git(path, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "inner")
}

linux("a snapshot shares only what git ignores and git's objects with the source", async () => {
  // given
  const { repoRoot: source, root } = await repo()
  const target = join(root, "base", "lower")
  await git(source, "remote", "add", "origin", "https://example.invalid/repo.git")
  await writeFile(join(source, "gone"), "gone\n")
  await git(source, "add", "gone")
  await rm(join(source, "gone"))
  await writeFile(join(source, "untracked"), "new\n")
  await mkdir(join(source, "node_modules", "pkg"), { recursive: true })
  await writeFile(join(source, "node_modules", "pkg", "index.js"), "installed\n")
  await writeFile(join(source, ".git", "info", "exclude"), "scratch/\n")
  await writeFile(join(source, ".git", "objects", "kept"), "object")
  await innerRepo(join(source, "scratch", "inner"))
  // The folder a submodule leaves behind on a branch without it: its git directory is named relative to it.
  await innerRepo(join(source, "leftover"))
  await mkdir(join(source, ".git", "modules"))
  await runtime.run(["mv", join(source, "leftover", ".git"), join(source, ".git", "modules", "leftover")])
  await writeFile(join(source, "leftover", ".git"), "gitdir: ../.git/modules/leftover\n")
  // when
  await snapshotCheckout(runtime, source, target, join(root, "base"))
  // then
  for (const path of ["tracked", "untracked", ".git/HEAD", ".git/config", "scratch/inner/file", "leftover/file"]) {
    expect(await readFile(join(target, path), "utf8")).toBe(await readFile(join(source, path), "utf8"))
    expect(await shared(join(target, path), join(source, path))).toBe(false)
  }
  for (const path of ["node_modules/pkg/index.js", ".git/objects/kept"])
    expect(await shared(join(target, path), join(source, path))).toBe(true)
  await expect(access(join(target, "gone"))).rejects.toThrow()
  for (const path of [".", "scratch/inner", "leftover"])
    expect(await git(join(target, path), "status", "--porcelain")).toBe(
      await git(join(source, path), "status", "--porcelain"),
    )
  expect(await git(target, "remote", "get-url", "origin")).toBe("https://example.invalid/repo.git")
})

linux("a repository without a commit is copied as it is", async () => {
  const { repoRoot: source, root } = await fixture()
  const target = join(root, "base", "lower")
  await git(source, "init")
  await writeFile(join(source, "staged"), "stage\n")
  await git(source, "add", "staged")
  await writeFile(join(source, "untracked"), "new\n")
  await snapshotCheckout(runtime, source, target, join(root, "base"))
  expect(await git(target, "status", "--porcelain")).toBe(await git(source, "status", "--porcelain"))
  expect(await readFile(join(target, "staged"), "utf8")).toBe("stage\n")
})

linux("a home directory that is the repository leaves out the clones and the desktop app's data", async () => {
  const { repoRoot: source } = await repo()
  const baseDir = join(source, ".omo", "wt", "t1")
  for (const path of ["wt/t0/m", "wt/t1", "desktop"]) await mkdir(join(source, ".omo", path), { recursive: true })
  for (const path of ["wt/t0/m/file", "desktop/live.db", "config"]) await writeFile(join(source, ".omo", path), path)
  await snapshotCheckout(runtime, source, join(baseDir, "lower"), baseDir)
  expect(await readFile(join(baseDir, "lower", ".omo", "config"), "utf8")).toBe("config")
  await expect(access(join(baseDir, "lower", ".omo", "wt"))).rejects.toThrow()
  await expect(access(join(baseDir, "lower", ".omo", "desktop"))).rejects.toThrow()
})

test("a file that cannot be linked is passed over, and any other failure of cp is not", async () => {
  // given
  const { repoRoot: source, root } = await repo()
  await writeFile(join(source, "ignored"), "")
  const failing = (stderr: string): BackendRuntime => ({
    ...runtime,
    run: async (argv) => ({ code: argv.includes("-al") ? 1 : 0, stdout: "", stderr }),
  })
  const warnings = spyOn(console, "warn").mockImplementation(() => {})
  try {
    // when
    await snapshotCheckout(
      failing("cp: cannot create hard link 'x' to 'ignored': Operation not permitted\n"),
      source,
      join(root, "one"),
      root,
    )
    // then
    expect(warnings).toHaveBeenCalled()
    await expect(
      snapshotCheckout(failing("cp: error writing 'x': No space left on device\n"), source, join(root, "two"), root),
    ).rejects.toBeInstanceOf(IsolationUnavailableError)
  } finally {
    warnings.mockRestore()
  }
})
