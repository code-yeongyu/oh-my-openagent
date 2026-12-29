import { afterEach, describe, expect, it } from "bun:test"
import { realpathSync } from "node:fs"
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createNodeGitExec, GitMemoryRepo, type GitExec } from "./index"
import type { GitLogOptions } from "./repo-types"
import { disableFixtureAutoMaintenance } from "./test-repo-config.test-support"
import { removeTree } from "../../../../test-support/remove-tree"

const tempDirs: string[] = []
const git = createNodeGitExec()

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => removeTree(dir, { maxRetries: 10, retryDelay: 200 })))
})

async function run(dir: string, argv: readonly string[], env: Record<string, string> = {}): Promise<string> {
  const identity = {
    GIT_AUTHOR_NAME: "김 A.",
    GIT_AUTHOR_EMAIL: "a@t",
    GIT_COMMITTER_NAME: "c",
    GIT_COMMITTER_EMAIL: "c@t",
  }
  const result = await git.run(argv, { cwd: dir, timeoutMs: 30_000, env: { ...process.env, ...identity, ...env } })
  if (result.code !== 0) throw new Error(`git ${argv.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

async function commit(dir: string, files: Record<string, string>, message: string, date = "1700000000 +0000") {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true })
    await writeFile(join(dir, path), content)
  }
  await run(dir, ["add", "-A"])
  await run(dir, ["commit", "-q", "--allow-empty", "--cleanup=verbatim", "-m", message], { GIT_COMMITTER_DATE: date })
}

async function tempDir(): Promise<string> {
  const dir = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-loose-reads-")))
  tempDirs.push(dir)
  return dir
}

async function newRepo(): Promise<string> {
  const dir = await tempDir()
  await run(dir, ["init", "-q", "-b", "main"])
  disableFixtureAutoMaintenance(dir)
  await commit(dir, { "system/persona.md": "p\n", "notes/a.md": "a\n", "notes/a/deep.md": "d\n" }, "root")
  return dir
}

function counted(dir: string): { readonly repo: GitMemoryRepo; readonly started: string[] } {
  const started: string[] = []
  const exec: GitExec = {
    run(argv, options) {
      started.push(argv.join(" "))
      return git.run(argv, options)
    },
  }
  return { repo: new GitMemoryRepo({ dir, agentId: "agent", exec }), started }
}

/** The same history with every object packed, so git itself answers each read. */
async function packedCopy(dir: string): Promise<GitMemoryRepo> {
  const copy = join(await tempDir(), "packed")
  await cp(dir, copy, { recursive: true })
  await run(copy, ["gc", "-q", "--prune=now"])
  return new GitMemoryRepo({ dir: copy, agentId: "agent" })
}

async function eventfulHistory(): Promise<string> {
  const dir = await newRepo()
  await commit(
    dir,
    { "notes/한글 이름.md": "가\n", "notes.md": "x\n" },
    "add\n\nbody one\n\nOmo-Session: s1\n",
    "1700000100 +0900",
  )
  await commit(
    dir,
    { "system/persona.md": "p2\n" },
    "\n\n two line\nsubject  \n\n\n  body\n\ntail\n\n",
    "1700000200 -0330",
  )
  await run(dir, ["mv", "notes/a.md", "notes/b.md"])
  await commit(dir, {}, "rename", "1700000300 +0545")
  await rm(join(dir, "notes/a"), { recursive: true })
  await commit(dir, { "notes/a": "a file now\n" }, "directory becomes file\n\nOmo-Writer: memory-tool\nOmo-Session: s1")
  await rm(join(dir, "notes/a"))
  await commit(dir, { "notes/a/again.md": "dir\n" }, "file becomes directory")
  await run(dir, ["update-index", "--add", "--cacheinfo", `160000,${await run(dir, ["rev-parse", "HEAD"])},sub`])
  await run(dir, ["update-index", "--chmod=+x", "notes.md"])
  await run(dir, ["commit", "-q", "-m", "submodule and mode"])
  await run(dir, ["commit", "-q", "--allow-empty", "-m", "empty"])
  return dir
}

describe("reads answered from loose objects", () => {
  it("#given a history of unusual commits #when any linear range is read #then the answer is git's and no process starts", async () => {
    const dir = await eventfulHistory()
    const packed = await packedCopy(dir)
    const { repo, started } = counted(dir)
    const commits = (await run(dir, ["rev-list", "HEAD"])).split("\n")
    const shapes: GitLogOptions[] = [
      {},
      { includePaths: true },
      { includePaths: true, paths: ["notes"] },
      { paths: ["system/persona.md", "notes/a"], limit: 2 },
      { grep: ["Omo-Writer: memory-tool", "Omo-Session: s1"] },
      { limit: 1 },
    ]

    for (const base of commits) {
      for (const shape of shapes) {
        const options = { ...shape, range: `${base}..${commits[0]}` }
        expect(await repo.log(options)).toEqual(await packed.log(options))
      }
    }

    expect(started).toEqual([])
  })

  it("#given a listed commit #when new commits arrive #then their files, contents and time are git's and no process starts", async () => {
    const dir = await newRepo()
    const { repo, started } = counted(dir)
    await repo.lsTree((await repo.head()) ?? "")
    expect(started).toEqual([expect.stringMatching(/^ls-tree /)])
    started.length = 0

    await commit(dir, { "notes/new/한글.md": "새 글\n", "notes/a.md": "a2\n" }, "one", "1700000100 +0900")
    await rm(join(dir, "notes/a/deep.md"))
    await commit(dir, {}, "two", "1700000200 +0900")

    const packed = await packedCopy(dir)
    const head = (await repo.head()) ?? ""
    const blobs = await repo.lsTreeBlobs(head)
    const oids = blobs.map((blob) => blob.oid)
    expect(blobs).toEqual(await packed.lsTreeBlobs("HEAD"))
    expect(await repo.lsTree(head)).toEqual(await packed.lsTree("HEAD"))
    expect(await repo.lsTree(head, "notes")).toEqual(await packed.lsTree("HEAD", "notes"))
    expect(await repo.readBlobs(oids)).toEqual(await packed.readBlobs(oids))
    expect(await repo.headCommitTimestamp()).toBe(await packed.headCommitTimestamp())
    expect(started).toEqual([])
  })

  it("#given a bounded query from an old packed commit #when new commits arrive #then only the first look starts git and every answer is git's", async () => {
    const dir = await newRepo()
    const base = await run(dir, ["rev-parse", "HEAD"])
    for (const index of [1, 2, 3]) await commit(dir, { "system/persona.md": `old ${index}\n` }, `old ${index}`)
    await run(dir, ["gc", "-q", "--prune=now"])
    const { repo, started } = counted(dir)
    const query = { paths: ["system/persona.md"], limit: 4 }

    // The first commit changes both directories, so their earlier listings are loose from then on.
    const looks = [["notes/a.md", "system/persona.md"], ["system/persona.md"], ["notes/b.md"], ["system/persona.md"]]
    for (const [index, paths] of looks.entries()) {
      await commit(dir, Object.fromEntries(paths.map((path) => [path, `new ${index}\n`])), `new ${index}`)
      const range = `${base}..${await repo.head()}`
      expect(await repo.log({ ...query, range })).toEqual(await (await packedCopy(dir)).log({ ...query, range }))
    }

    expect(started).toHaveLength(1)
  })

  it("#given a merge, packed history or a replaced commit #when it is read #then git answers", async () => {
    const dir = await newRepo()
    const base = await run(dir, ["rev-parse", "HEAD"])
    await run(dir, ["checkout", "-q", "-b", "side"])
    await commit(dir, { "notes/side.md": "s\n" }, "side")
    await run(dir, ["checkout", "-q", "main"])
    await commit(dir, { "notes/main.md": "m\n" }, "main")
    await run(dir, ["merge", "-q", "--no-ff", "--no-edit", "side"])
    const merge = await run(dir, ["rev-parse", "HEAD"])
    const merged = counted(dir)
    expect((await merged.repo.log({ range: `${base}..${merge}` })).map((entry) => entry.subject)).toHaveLength(3)
    expect(merged.started).toHaveLength(1)

    await run(dir, ["gc", "-q", "--prune=now"])
    await commit(dir, { "notes/after.md": "x\n" }, "after")
    const after = await run(dir, ["rev-parse", "HEAD"])
    expect((await merged.repo.log({ range: `${merge}..${after}`, includePaths: true }))[0]?.paths).toEqual([
      "notes/after.md",
    ])

    const rewritten = await run(dir, ["commit-tree", `${after}^{tree}`, "-p", merge, "-m", "replacement"])
    await run(dir, ["replace", after, rewritten])
    expect((await merged.repo.log({ range: `${merge}..${after}` }))[0]?.subject).toBe("replacement")
  })
})
