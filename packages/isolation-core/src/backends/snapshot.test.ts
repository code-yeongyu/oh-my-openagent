import { expect, spyOn, test } from "bun:test"
import { access, chmod, mkdir, readFile, readdir, readlink, rm, stat, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { fixture } from "../test-fixture"
import { IsolationUnavailableError } from "../backend"
import { git, repo } from "./git-fixture"
import { runtime } from "./runtime"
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
  await mkdir(join(root, "base"))
  await snapshotCheckout(runtime, source, target, { id: "test", baseDir: join(root, "base"), crossDevice: false })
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

linux("folders nobody may write to and a folder that became a symlink are copied", async () => {
  // given more files than one cp takes, and an ignored one, in a folder without write permission
  const { repoRoot: source, root } = await repo()
  const [target, frozen] = [join(root, "base", "lower"), join(source, "frozen")]
  await mkdir(join(root, "base"))
  await mkdir(frozen)
  for (let at = 0; at < 500; at++) await writeFile(join(frozen, `file${at}`), "")
  await writeFile(join(frozen, "ignored"), "")
  for (const folder of ["folder", "other"]) {
    await mkdir(join(source, folder))
    await writeFile(join(source, folder, "file"), folder)
  }
  await git(source, "add", ".")
  await rm(join(source, "folder"), { recursive: true })
  await symlink("other", join(source, "folder"))
  await chmod(frozen, 0o555)
  try {
    // when
    await snapshotCheckout(runtime, source, target, { id: "modes", baseDir: join(root, "base"), crossDevice: false })
    // then
    expect((await readdir(join(target, "frozen"))).length).toBe(501)
    expect(await readlink(join(target, "folder"))).toBe("other")
    expect(await git(target, "status", "--porcelain")).toBe(await git(source, "status", "--porcelain"))
  } finally {
    await chmod(frozen, 0o755)
  }
})

linux("a repository without a commit is copied as it is", async () => {
  const { repoRoot: source, root } = await fixture()
  const target = join(root, "base", "lower")
  await git(source, "init")
  await writeFile(join(source, "staged"), "stage\n")
  await git(source, "add", "staged")
  await writeFile(join(source, "untracked"), "new\n")
  await mkdir(join(root, "base"))
  await snapshotCheckout(runtime, source, target, { id: "test", baseDir: join(root, "base"), crossDevice: false })
  expect(await git(target, "status", "--porcelain")).toBe(await git(source, "status", "--porcelain"))
  expect(await readFile(join(target, "staged"), "utf8")).toBe("stage\n")
})

linux("a home directory that is the repository leaves out the clones and the desktop app's data", async () => {
  // given
  const { repoRoot: source } = await repo()
  const omoHome = process.env.OMO_HOME
  process.env.OMO_HOME = join(source, ".omo")
  try {
    const baseDir = join(source, ".omo", "wt", "t1")
    await mkdir(baseDir, { recursive: true })
    await innerRepo(join(source, ".omo", "wt", "t0", "m"))
    await innerRepo(join(source, ".omo", "desktop", "worktree"))
    await writeFile(join(source, ".omo", "desktop", "live.db"), "live")
    await writeFile(join(source, ".omo", "config"), "config")
    // when
    await snapshotCheckout(runtime, source, join(baseDir, "lower"), { id: "t1", baseDir, crossDevice: false })
    // then
    expect(await readdir(join(baseDir, "lower", ".omo"))).toEqual(["config"])
    // and a clone is a checkout like any other to a task started in it
    const clone = join(source, ".omo", "wt", "t0", "m")
    const inner = { id: "t2", baseDir: join(source, ".omo", "wt", "t2"), crossDevice: false }
    await mkdir(inner.baseDir)
    await snapshotCheckout(runtime, clone, join(inner.baseDir, "lower"), inner)
    expect(await readFile(join(inner.baseDir, "lower", "file"), "utf8")).toBe("inner\n")
  } finally {
    if (omoHome === undefined) delete process.env.OMO_HOME
    else process.env.OMO_HOME = omoHome
  }
})

test("an ignored file that cannot be linked is passed over, but nothing of git's and no other failure is", async () => {
  // given
  const { repoRoot: source, root } = await repo()
  await writeFile(join(source, "ignored"), "")
  const baseDir = join(root, "base")
  await mkdir(baseDir)
  const refused = "cp: cannot create hard link 'x' to 'y': Operation not permitted\n"
  const take = (path: string, stderr: string) =>
    snapshotCheckout(
      {
        ...runtime,
        run: async (argv) => ({ code: argv.includes("-al") && argv.includes(path) ? 1 : 0, stdout: "", stderr }),
      },
      source,
      join(baseDir, path, stderr.length.toString()),
      { id: "links", baseDir, crossDevice: false },
    )
  const warnings = spyOn(console, "warn").mockImplementation(() => {})
  try {
    // when, then
    await take("ignored", refused)
    expect(warnings).toHaveBeenCalledTimes(1)
    await expect(take(".git", refused)).rejects.toBeInstanceOf(IsolationUnavailableError)
    const taken = { id: "taken", baseDir, crossDevice: false }
    await writeFile(join(baseDir, "file"), "")
    await expect(snapshotCheckout(runtime, source, join(baseDir, "file"), taken)).rejects.toBeInstanceOf(
      IsolationUnavailableError,
    )
    await expect(take("ignored", "cp: error writing 'x': No space left on device\n")).rejects.toBeInstanceOf(
      IsolationUnavailableError,
    )
  } finally {
    warnings.mockRestore()
  }
})

linux("a copy larger than its limit is refused before it is made", async () => {
  const { repoRoot: source, root } = await repo()
  await writeFile(join(source, "untracked"), "123456")
  const target = join(root, "base", "lower")
  await mkdir(join(root, "base"))
  const ctx = { id: "limit", baseDir: join(root, "base"), crossDevice: false, maxCopyBytes: 5 }
  await expect(snapshotCheckout(runtime, source, target, ctx)).rejects.toBeInstanceOf(IsolationUnavailableError)
  await expect(access(join(target, "untracked"))).rejects.toThrow()
})
