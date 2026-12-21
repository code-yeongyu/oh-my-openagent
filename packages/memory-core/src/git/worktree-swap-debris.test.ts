import { afterEach, describe, expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildDefaultSeedFiles } from "../seeds"
import { DirtyRepoError, GitMemoryRepo, StrandedWorktreeSwapError } from "./index"
import { recoverStrandedWorktreeSwaps } from "./worktree-swap-debris"

const AUTHOR = { agentId: "worktree-swap-debris", authorName: "Worktree Swap Debris" }
const NOTE = "notes/a.md"
const HEAD_TEXT = "---\ndescription: A\n---\nhead\n"
const STAGED_TEXT = "---\ndescription: A\n---\nhead\nstaged\n"
const PROCESS_BOUND_MS = 15_000
const tempDirs: string[] = []
const liveChildren: Bun.Subprocess[] = []

afterEach(async () => {
  for (const child of liveChildren.splice(0)) {
    child.kill("SIGKILL")
    await child.exited
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "worktree-swap-debris-"))
  tempDirs.push(dir)
  const repo = new GitMemoryRepo({ dir, agentId: AUTHOR.agentId })
  await repo.init({ seedFiles: buildDefaultSeedFiles() })
  await mkdir(join(dir, "notes"), { recursive: true })
  await writeFile(join(dir, NOTE), HEAD_TEXT)
  await repo.commitWrite([NOTE], "seed note", AUTHOR)
  await writeFile(join(dir, NOTE), STAGED_TEXT)
  await Bun.spawn(["git", "add", "--", NOTE], { cwd: dir }).exited
  return { dir, repo }
}

async function within<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`waited ${PROCESS_BOUND_MS}ms for ${what}`)), PROCESS_BOUND_MS)
  })
  try {
    return await Promise.race([work, bound])
  } finally {
    clearTimeout(timer)
  }
}

async function deadPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", ""])
  await child.exited
  return child.pid
}

async function liveChild(cwd?: string): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", "console.log('ready'); setInterval(() => {}, 1 << 30)"], {
    stdout: "pipe",
    ...(cwd === undefined ? {} : { cwd }),
  })
  liveChildren.push(child)
  const reader = child.stdout.getReader()
  const { value } = await within(reader.read(), "the live child to print ready")
  reader.releaseLock()
  expect(new TextDecoder().decode(value)).toContain("ready")
  return child.pid
}

async function artifact(dir: string, kind: "moved" | "temporary" | "reserved", pid: number, text: string) {
  const name = { moved: "omo-moved", temporary: "omo", reserved: "omo-reserved" }[kind]
  const path = `notes/.a.md.${name}-${pid}-${randomUUID()}`
  await writeFile(join(dir, path), text)
  return path
}

async function lines(repo: GitMemoryRepo): Promise<string[]> {
  return (await repo.status()).split("\n").filter(Boolean)
}

async function swapNames(dir: string): Promise<string[]> {
  return (await readdir(join(dir, "notes"))).filter((name) => name.includes(".omo-"))
}

async function blob(dir: string, revision: string): Promise<string> {
  const child = Bun.spawn(["git", "cat-file", "-p", revision], { cwd: dir, stdout: "pipe", stderr: "pipe" })
  const text = await new Response(child.stdout).text()
  await child.exited
  return child.exitCode === 0 ? text : ""
}

// Every byte string an artifact held must still be somewhere after recovery: in the file at the
// target, in a kept artifact, or in the HEAD or index blob of the target.
async function expectNoContentLoss(dir: string, before: ReadonlyMap<string, string>) {
  const survivors = new Set([await blob(dir, `HEAD:${NOTE}`), await blob(dir, `:${NOTE}`)])
  survivors.add(await readFile(join(dir, NOTE), "utf8").catch(() => ""))
  for (const name of await swapNames(dir))
    survivors.add(await readFile(join(dir, "notes", name), "utf8").catch(() => ""))
  for (const [path, text] of before) expect({ path, kept: survivors.has(text) }).toEqual({ path, kept: true })
}

async function snapshot(dir: string, paths: readonly string[]): Promise<Map<string, string>> {
  return new Map(await Promise.all(paths.map(async (path) => [path, await readFile(join(dir, path), "utf8")] as const)))
}

describe("recovering what an interrupted worktree swap left behind (#17563)", () => {
  test("#given the moved file of a dead writer and no target #when a write settles #then the moved bytes go back to the target", async () => {
    const { dir, repo } = await fixture()
    await rm(join(dir, NOTE))
    const moved = await artifact(dir, "moved", await deadPid(), STAGED_TEXT)
    const before = await snapshot(dir, [moved])

    const status = await repo.statusAfterSwapRecovery()

    expect(status.split("\n").filter(Boolean)).toEqual([`M  ${NOTE}`])
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(STAGED_TEXT)
    expect(await swapNames(dir)).toEqual([])
    await expectNoContentLoss(dir, before)
  })

  test("#given a moved file whose bytes match neither HEAD nor the index #when the target is missing #then it is restored byte for byte", async () => {
    const { dir, repo } = await fixture()
    await rm(join(dir, NOTE))
    const before = await snapshot(dir, [
      await artifact(dir, "moved", await deadPid(), "---\ndescription: A\n---\nnot in git\n"),
    ])

    await repo.statusAfterSwapRecovery()

    expect(await readFile(join(dir, NOTE), "utf8")).toBe("---\ndescription: A\n---\nnot in git\n")
    expect(await swapNames(dir)).toEqual([])
    await expectNoContentLoss(dir, before)
  })

  // Porcelain C-quotes a name holding `"` or `\` even with core.quotePath=false; Windows cannot hold such a name.
  test.skipIf(process.platform === "win32")(
    "#given a dead writer's moved file for a note whose name porcelain quotes #when a write settles #then the moved bytes go back to the target",
    async () => {
      const { dir, repo } = await fixture()
      const quoted = 'notes/say "hi" \\ there.md'
      const moved = `notes/.say "hi" \\ there.md.omo-moved-${await deadPid()}-${randomUUID()}`
      await writeFile(join(dir, moved), HEAD_TEXT)
      const porcelain = await repo.status()
      expect(porcelain).toContain('?? "notes/.say \\"hi\\" \\\\ there.md.omo-moved-')

      const recovery = await recoverStrandedWorktreeSwaps({
        dir,
        git: { result: async () => ({ code: 1, stdout: "", stderr: "" }) },
        porcelain,
        processesWorkingIn: async () => [],
      })

      expect(recovery).toEqual({ restored: [moved], removed: [], kept: [] })
      expect(await readFile(join(dir, quoted), "utf8")).toBe(HEAD_TEXT)
      expect(await swapNames(dir)).toEqual([])
    },
  )

  test("#given two identical moved files and no target #when a write settles #then one is restored and the duplicate removed", async () => {
    const { dir, repo } = await fixture()
    await rm(join(dir, NOTE))
    const pid = await deadPid()
    const before = await snapshot(dir, [
      await artifact(dir, "moved", pid, STAGED_TEXT),
      await artifact(dir, "moved", pid, STAGED_TEXT),
    ])

    await repo.statusAfterSwapRecovery()

    expect(await readFile(join(dir, NOTE), "utf8")).toBe(STAGED_TEXT)
    expect(await swapNames(dir)).toEqual([])
    await expectNoContentLoss(dir, before)
  })

  test("#given differing moved files where one matches the index #when a write settles #then that one is restored and the unknown one is kept and reported", async () => {
    const { dir, repo } = await fixture()
    await rm(join(dir, NOTE))
    const pid = await deadPid()
    const staged = await artifact(dir, "moved", pid, STAGED_TEXT)
    const unknown = await artifact(dir, "moved", pid, "---\ndescription: A\n---\nunknown\n")
    const before = await snapshot(dir, [staged, unknown])

    const failure = await repo.statusAfterSwapRecovery().catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(StrandedWorktreeSwapError)
    expect((failure as StrandedWorktreeSwapError).kept).toEqual([{ path: unknown, reason: "content-not-in-git" }])
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(STAGED_TEXT)
    await expectNoContentLoss(dir, before)
  })

  test("#given differing moved files that match nothing in git #when the target is missing #then nothing is restored and all are kept", async () => {
    const { dir, repo } = await fixture()
    await rm(join(dir, NOTE))
    const pid = await deadPid()
    const first = await artifact(dir, "moved", pid, "one\n")
    const second = await artifact(dir, "moved", pid, "two\n")

    const failure = await repo.statusAfterSwapRecovery().catch((error: unknown) => error)

    expect((failure as StrandedWorktreeSwapError).kept.map(({ reason }) => reason)).toEqual(["ambiguous", "ambiguous"])
    expect(await readFile(join(dir, NOTE), "utf8").catch(() => "missing")).toBe("missing")
    expect([...(await snapshot(dir, [first, second])).values()]).toEqual(["one\n", "two\n"])
  })

  test("#given a moved file next to its target #when its bytes are a copy git has #then it is removed and the target is untouched", async () => {
    const { dir, repo } = await fixture()
    const before = await snapshot(dir, [await artifact(dir, "moved", await deadPid(), HEAD_TEXT)])

    expect(await lines(repo)).toHaveLength(2)
    const status = await repo.statusAfterSwapRecovery()

    expect(status.split("\n").filter(Boolean)).toEqual([`M  ${NOTE}`])
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(STAGED_TEXT)
    expect(await swapNames(dir)).toEqual([])
    await expectNoContentLoss(dir, before)
  })

  test("#given a moved file next to its target #when its bytes are nowhere in git #then it is kept and the target is untouched", async () => {
    const { dir, repo } = await fixture()
    const moved = await artifact(dir, "moved", await deadPid(), "only copy\n")

    const failure = await repo.statusAfterSwapRecovery().catch((error: unknown) => error)

    expect((failure as StrandedWorktreeSwapError).kept).toEqual([{ path: moved, reason: "content-not-in-git" }])
    expect(await readFile(join(dir, moved), "utf8")).toBe("only copy\n")
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(STAGED_TEXT)
  })

  test("#given the moved file of a live writer #when a write settles #then nothing changes and the debris is reported", async () => {
    const { dir, repo } = await fixture()
    await rm(join(dir, NOTE))
    const livePid = await liveChild()
    const live = await artifact(dir, "moved", livePid, STAGED_TEXT)
    const own = await artifact(dir, "temporary", process.pid, STAGED_TEXT)

    const failure = await repo.statusAfterSwapRecovery().catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(StrandedWorktreeSwapError)
    expect((failure as StrandedWorktreeSwapError).kept.map(({ path, reason }) => `${reason} ${path}`).sort()).toEqual(
      [`owner-alive ${live}`, `owner-alive ${own}`].sort(),
    )
    expect((failure as StrandedWorktreeSwapError).kept.map(({ pids }) => [...(pids ?? [])].sort())).toEqual([
      [livePid, process.pid].sort(),
      [livePid, process.pid].sort(),
    ])
    expect(await readFile(join(dir, NOTE), "utf8").catch(() => "missing")).toBe("missing")
    expect((await swapNames(dir)).length).toBe(2)
  })

  // The scan's answer is injected: a real /proc or lsof scan is indeterminate on any host running a same-uid
  // process whose cwd it cannot read (ssh-agent, gpg-agent), and that host takes the no-answer path below.
  test("#given a dead writer's moved file #when another process works inside the repository #then nothing changes", async () => {
    const { dir } = await fixture()
    await rm(join(dir, NOTE))
    const moved = await artifact(dir, "moved", await deadPid(), STAGED_TEXT)
    const user = await liveChild(dir)

    const recovery = await recoverStrandedWorktreeSwaps({
      dir,
      git: { result: async () => ({ code: 1, stdout: "", stderr: "" }) },
      porcelain: `?? ${moved}\n`,
      processesWorkingIn: async () => [user],
    })

    expect(recovery).toEqual({
      restored: [],
      removed: [],
      kept: [{ path: moved, reason: "repo-in-use", pids: [user] }],
    })
    expect(await readFile(join(dir, NOTE), "utf8").catch(() => "missing")).toBe("missing")
    expect(await readFile(join(dir, moved), "utf8")).toBe(STAGED_TEXT)
  })

  test("#given swap debris next to the user's own edit #when the clean check runs #then only the debris is settled and the edit is reported untouched", async () => {
    const { dir, repo } = await fixture()
    await rm(join(dir, NOTE))
    await artifact(dir, "moved", await deadPid(), STAGED_TEXT)
    await writeFile(join(dir, "notes/user.md"), "my own edit\n")

    const failure = await repo.cleanCheck().catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(DirtyRepoError)
    expect((failure as DirtyRepoError).porcelain.split("\n").filter(Boolean)).toEqual([
      `M  ${NOTE}`,
      "?? notes/user.md",
    ])
    expect(await readFile(join(dir, "notes/user.md"), "utf8")).toBe("my own edit\n")
  })

  test("#given a dead writer's temporary, claim and reservation #when a write settles #then they are removed and the moved file restored", async () => {
    const { dir, repo } = await fixture()
    const pid = await deadPid()
    await rm(join(dir, NOTE))
    await mkdir(join(dir, NOTE))
    await writeFile(join(dir, NOTE, ".omo-reservation"), randomUUID())
    const moved = await artifact(dir, "moved", pid, STAGED_TEXT)
    await artifact(dir, "temporary", pid, STAGED_TEXT.slice(0, 7))
    const claim = `notes/.a.md.omo-reserved-${pid}-${randomUUID()}`
    await mkdir(join(dir, claim))
    await writeFile(join(dir, claim, ".omo-reservation"), randomUUID())
    const before = await snapshot(dir, [moved])

    const status = await repo.statusAfterSwapRecovery()

    expect(status.split("\n").filter(Boolean)).toEqual([`M  ${NOTE}`])
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(STAGED_TEXT)
    expect(await swapNames(dir)).toEqual([])
    await expectNoContentLoss(dir, before)
  })

  test("#given a claimed regular file and no target #when a write settles #then the claimed file goes back to the target", async () => {
    const { dir, repo } = await fixture()
    await rm(join(dir, NOTE))
    await artifact(dir, "reserved", await deadPid(), "foreign bytes\n")

    await repo.statusAfterSwapRecovery()

    expect(await readFile(join(dir, NOTE), "utf8")).toBe("foreign bytes\n")
    expect(await swapNames(dir)).toEqual([])
  })

  test("#given a reservation directory holding more than its marker #when a write settles #then it is kept", async () => {
    const { dir, repo } = await fixture()
    await rm(join(dir, NOTE))
    await mkdir(join(dir, NOTE))
    await writeFile(join(dir, NOTE, ".omo-reservation"), randomUUID())
    await writeFile(join(dir, NOTE, "keep.md"), "someone's file\n")

    const failure = await repo.statusAfterSwapRecovery().catch((error: unknown) => error)

    expect((failure as StrandedWorktreeSwapError).kept).toEqual([{ path: NOTE, reason: "not-swap-debris" }])
    expect(await readFile(join(dir, NOTE, "keep.md"), "utf8")).toBe("someone's file\n")
  })

  test("#given a host whose repository-user scan cannot answer #when a dead writer left a moved file and a lone reservation #then the moved file is restored and the owner-less reservation kept", async () => {
    const { dir } = await fixture()
    await rm(join(dir, NOTE))
    const moved = await artifact(dir, "moved", await deadPid(), STAGED_TEXT)
    await mkdir(join(dir, "notes/b.md"))
    await writeFile(join(dir, "notes/b.md/.omo-reservation"), randomUUID())

    const recovery = await recoverStrandedWorktreeSwaps({
      dir,
      git: { result: async () => ({ code: 1, stdout: "", stderr: "" }) },
      porcelain: `?? ${moved}\n?? notes/b.md/.omo-reservation\n`,
      processesWorkingIn: async () => null,
    })

    expect(recovery).toEqual({
      restored: [moved],
      removed: [],
      kept: [{ path: "notes/b.md", reason: "owner-unknown" }],
    })
    expect(await readFile(join(dir, NOTE), "utf8")).toBe(STAGED_TEXT)
    expect(await readdir(join(dir, "notes/b.md"))).toEqual([".omo-reservation"])
  })

  test("#given a dead writer's moved file and a reservation whose marker was never written #when a write settles #then the empty reservation is removed and the moved file restored", async () => {
    const { dir, repo } = await fixture()
    await rm(join(dir, NOTE))
    await mkdir(join(dir, NOTE))
    await writeFile(join(dir, NOTE, ".omo-reservation"), "")
    const before = await snapshot(dir, [await artifact(dir, "moved", await deadPid(), STAGED_TEXT)])

    await repo.statusAfterSwapRecovery()

    expect(await readFile(join(dir, NOTE), "utf8")).toBe(STAGED_TEXT)
    expect(await swapNames(dir)).toEqual([])
    await expectNoContentLoss(dir, before)
  })

  test("#given a host whose repository-user scan cannot answer #when a lone reservation holds someone's file #then it is kept as not swap debris", async () => {
    const { dir } = await fixture()
    await mkdir(join(dir, "notes/c.md"))
    await writeFile(join(dir, "notes/c.md/.omo-reservation"), randomUUID())
    await writeFile(join(dir, "notes/c.md/keep.md"), "someone's file\n")

    const recovery = await recoverStrandedWorktreeSwaps({
      dir,
      git: { result: async () => ({ code: 1, stdout: "", stderr: "" }) },
      porcelain: "?? notes/c.md/.omo-reservation\n?? notes/c.md/keep.md\n",
      processesWorkingIn: async () => null,
    })

    expect(recovery.kept).toEqual([{ path: "notes/c.md", reason: "not-swap-debris" }])
    expect(await readFile(join(dir, "notes/c.md/keep.md"), "utf8")).toBe("someone's file\n")
  })

  test("#given a reservation directory whose marker is not a UUID #when a write settles #then it is kept with its file", async () => {
    const { dir, repo } = await fixture()
    await mkdir(join(dir, "notes/sub"))
    await writeFile(join(dir, "notes/sub/.omo-reservation"), "a user's own text\n")

    const failure = await repo.statusAfterSwapRecovery().catch((error: unknown) => error)

    expect((failure as StrandedWorktreeSwapError).kept).toEqual([{ path: "notes/sub", reason: "not-swap-debris" }])
    expect(await readFile(join(dir, "notes/sub/.omo-reservation"), "utf8")).toBe("a user's own text\n")
  })

  test("#given a dead writer's leftover copy next to its target #when a commit is written without a clean check #then the copy is settled and the commit lands", async () => {
    const { dir, repo } = await fixture()
    await repo.commitWrite([NOTE], "commit the staged note", AUTHOR)
    await artifact(dir, "moved", await deadPid(), STAGED_TEXT)
    await writeFile(join(dir, "notes/b.md"), "---\ndescription: B\n---\nb\n")

    const result = await repo.commitWrite(["notes/b.md"], "write b", AUTHOR)

    expect(result.committed).toBe(true)
    expect(await swapNames(dir)).toEqual([])
    expect(await lines(repo)).toEqual([])
  })

  test("#given no swap debris #when a write settles #then no process scan runs and look-alike or tracked names are ignored", async () => {
    const { dir } = await fixture()
    await writeFile(join(dir, "notes/.a.md.omo-moved-notapid"), "x\n")
    let scans = 0

    const recovery = await recoverStrandedWorktreeSwaps({
      dir,
      git: { result: async () => ({ code: 1, stdout: "", stderr: "" }) },
      porcelain: `M  ${NOTE}\n?? notes/.a.md.omo-moved-notapid\nM  notes/.b.md.omo-moved-1-${randomUUID()}\n`,
      processesWorkingIn: async () => {
        scans += 1
        return []
      },
    })

    expect(recovery).toEqual({ restored: [], removed: [], kept: [] })
    expect(scans).toBe(0)
  })
})
