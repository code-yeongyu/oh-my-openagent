import { expect, onTestFinished, spyOn, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitMemoryRepo } from "../git"
import { createNodeGitExec } from "../git/exec"
import { PRODUCTION_LOCK_SCANS } from "../git/lock-scans"
import { buildIdentityPaths } from "../identity"
import { createLockRecord, memoryWriterLockPath } from "../locks"
import { decideCommand, decideMessage, type AgreementCommand } from "./decide"
import { changeLedger, readLedger } from "./ledger"
import { AGREEMENTS_LOG_PATH as log, AGREEMENTS_PATH as picture } from "./types"

const author = { agentId: "fixture", authorName: "Fixture" }
const header = "---\ndescription: Agreements\n---\n"
const id = "1111111111"
const row = "- [global] Ask <!-- id: 1111111111; n: 2 -->\n"
const add = { op: "add", scope: "global", text: "Build" } as const

async function fixture(content = header + row) {
  const root = await mkdtemp(join(tmpdir(), "publish-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const paths = buildIdentityPaths(root, author.agentId)
  const exec = createNodeGitExec()
  const repo = new GitMemoryRepo({ dir: paths.repo, agentId: author.agentId, exec })
  await repo.init({ seedFiles: [{ relativePath: picture, content }] })
  const run = (cmd: AgreementCommand) => changeLedger(repo, author, (ops) => decideCommand(ops, cmd, 10))
  return { repo, paths, run, exec, lock: join(repo.dir, ".git", "index.lock") }
}

async function strandedByDeadWriter(record: { git_activity_lock?: true }) {
  const item = await fixture()
  const dead = spawnSync(process.execPath, ["-e", ""])
  await mkdir(item.paths.locks, { recursive: true })
  await writeFile(
    memoryWriterLockPath(item.paths.locks),
    JSON.stringify({
      ...(await createLockRecord("memory-write")),
      git_activity_lock: undefined,
      pid: dead.pid,
      process_start: "unavailable",
      ...record,
    }),
  )
  await writeFile(item.lock, "")
  return item
}

// Windows cannot tell whether anything still uses the lock, so there it stays and is named.
const recovers = process.platform !== "win32"
test(`3.10 a proven dead writer's stranded index lock is ${recovers ? "recovered" : "kept and named"} during publication`, async () => {
  // given
  const { run, lock, repo } = await strandedByDeadWriter({ git_activity_lock: true })
  // when
  const change = run(add)
  // then
  if (!recovers) {
    await expect(change).rejects.toThrow(/\/memory unlock .*index\.lock/)
    expect(await readFile(lock, "utf8")).toBe("")
    return
  }
  await change
  expect((await readLedger(repo)).rows).toHaveLength(2)
  expect((await repo.status()).trim()).toBe("")
})

test("3.10 a dead writer's index lock is kept and named when nobody can tell who uses the repository", async () => {
  // given
  const { run, lock } = await strandedByDeadWriter({})
  const users = spyOn(PRODUCTION_LOCK_SCANS, "findRepoUsers").mockResolvedValue(null)
  const holders = spyOn(PRODUCTION_LOCK_SCANS, "findHolders").mockResolvedValue([])
  onTestFinished(() => {
    users.mockRestore()
    holders.mockRestore()
  })
  // when
  await expect(run(add)).rejects.toThrow(/\/memory unlock .*index\.lock/)
  // then
  expect(users).toHaveBeenCalled()
  expect(await readFile(lock, "utf8")).toBe("")
})

test("3.10 a foreign index lock stays and the error names it", async () => {
  // given
  const { run, lock } = await fixture()
  await writeFile(lock, "busy")
  // when
  await expect(run(add)).rejects.toThrow(/\/memory unlock .*index\.lock/)
  // then
  expect(await readFile(lock, "utf8")).toBe("busy")
})

test("3.10 a stale worktree cannot erase a retirement", async () => {
  // given
  const { repo, run } = await fixture()
  await run(add)
  const path = join(repo.dir, log)
  const prior = await readFile(path)
  await run({ op: "retire", id })
  await writeFile(path, prior)
  // when
  await run({ ...add, text: "Test" })
  // then
  expect((await readLedger(repo)).retired).toMatchObject([{ id }])
  expect((await repo.status()).trim()).toBe("")
})

test.each([log, picture])("3.10 a staged edit of %s is preserved and named", async (path) => {
  // given
  const { repo, run } = await fixture()
  const oid = await repo.pathState.hashIndexBlob(path, "personal edit", true)
  await repo.pathState.setIndex(path, { mode: "100644", oid })
  // when
  await expect(run(add)).rejects.toThrow(/staged.*agreements/i)
  // then
  expect((await repo.pathState.capture(path)).index?.oid).toBe(oid)
})

test("3.10 changing the index at publication cannot split the verified commit", async () => {
  // given
  const { repo, run, exec } = await fixture()
  await run(add)
  const git = exec.run.bind(exec)
  let raced = false
  exec.run = async (args, options) => {
    if (!raced && (args.includes("commit") || args.includes("update-ref"))) {
      raced = true
      await git(["restore", "--staged", log], { ...options, cwd: repo.dir })
    }
    return git(args, options)
  }
  // when
  await run({ op: "retire", id })
  // then
  expect(raced).toBe(true)
  expect((await readLedger(repo)).retired).toMatchObject([{ id }])
  expect((await repo.status()).trim()).toBe("")
})

test("3.15 a caller cannot poison a cached projection", async () => {
  // given
  const { repo } = await fixture()
  const ledger = await readLedger(repo)
  // when
  Object.assign(ledger.rows[0] ?? {}, { n: 42 })
  Map.prototype.clear.call(ledger.rules)
  // then
  const again = await readLedger(repo)
  expect(again.rows[0]?.n).toBe(2)
  expect(again.rules.size).toBe(1)
})

test("3.1 opaque bytes survive an append including a missing LF", async () => {
  // given
  const { repo, run } = await fixture()
  const path = join(repo.dir, log)
  const opaque = Buffer.from([254, 10, 252])
  await writeFile(path, opaque)
  await repo.commitWrite([log], "opaque", author)
  // when
  await run(add)
  // then
  expect((await readFile(path)).subarray(0, 4)).toEqual(Buffer.concat([opaque, Buffer.from("\n")]))
  expect((await readLedger(repo)).bad).toEqual([1, 2])
})

test.each(["Bad <!-- since: 2026-02-30 -->", "A --> B", "Open <!--"])(
  "3.9 keeps damaged row %s verbatim",
  async (bad) => {
    // given
    const raw = "  - [global] " + bad + "  \r\n"
    const { repo, run } = await fixture(header + row + raw)
    // when
    const before = await readLedger(repo)
    await run(add)
    // then
    expect(before.rows).toHaveLength(1)
    expect((await readLedger(repo)).picture).toContain(raw)
  },
)

test("3.9 damaged header cannot hide a valid log", async () => {
  // given
  const { repo, run } = await fixture()
  await run(add)
  const damage = "---\nbroken\n---\n"
  await writeFile(join(repo.dir, picture), damage + row)
  await repo.commitWrite([picture], "damaged header", author)
  // when
  expect((await readLedger(repo)).rows).toHaveLength(2)
  await run({ op: "retire", id })
  // then
  expect((await readLedger(repo)).picture).toContain(damage)
})

test.each(["A <!-- B", "A --> B"])("refuse comment delimiters in %s before appending", (text) => {
  // given
  const source = { sessionId: "s", messageId: "m" }
  // when
  const decide = () =>
    decideMessage([], { ...add, text, op: "instruction", source, sentAt: 1 }, { limit: 2, threshold: 1 })
  // then
  expect(decide).toThrow(/comment/i)
  expect(() => decideCommand([], { ...add, text }, 1)).toThrow(/comment/i)
})

test("Git without hook run still checks the private tree, honors vetoes and runs post-commit once", async () => {
  // given
  const { repo, exec, run } = await fixture()
  const git = exec.run.bind(exec)
  exec.run = (args, opts) => {
    if (args[0] === "hook") return Promise.resolve({ code: 1, stdout: "", stderr: "unsupported" })
    if (args[0] === "--list-cmds=builtins") return Promise.resolve({ code: 0, stdout: "merge\n", stderr: "" })
    return git(args, opts)
  }
  await mkdir(join(repo.dir, ".git/hooks"), { recursive: true })
  const hook = async (name: string, body: string) => {
    const path = join(repo.dir, ".git/hooks", name)
    await rm(path, { force: true })
    await writeFile(path, "#!/bin/sh\nset -e\n" + body + "\n", { mode: 0o755 })
  }
  const head = await repo.head()
  await hook("pre-commit", "echo refused >&2; exit 2")
  await hook("commit-msg", 'test -s "$1"; echo veto >&2; exit 3')
  await hook("post-commit", "echo done >> .git/trace")
  // when
  await expect(run(add)).rejects.toThrow("refused")
  await hook("pre-commit", "git diff --cached --name-only >> .git/trace")
  await expect(run(add)).rejects.toThrow("veto")
  expect(await repo.head()).toBe(head)
  await hook("commit-msg", 'test -s "$1"; echo accepted >> .git/trace')
  await run(add)
  // then
  expect((await readFile(join(repo.dir, ".git/trace"), "utf8")).trim().split(/\r?\n/)).toEqual([
    log,
    picture,
    log,
    picture,
    "accepted",
    "done",
  ])
})
