import { expect, onTestFinished, test } from "bun:test"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mkdtemp, rm, writeFile } from "../fs/resilient"
import { GitMemoryRepo } from "../git"
import { decideCommand, decideMessage } from "./decide"
import { readLedger, changeLedger } from "./ledger"
import { AGREEMENTS_LOG_PATH, line } from "./ops"
import { AGREEMENTS_PATH } from "./types"
import { episodes } from "./project"

const author = { agentId: "fixture", authorName: "Fixture" }
const legacy =
  "---\ndescription: Agreements\n---\n\n- [project] Ask <!-- id: 1234567890; by: human; n: 2; status: active -->\n"
const command = { op: "add", scope: "global", text: "Check output" } as const

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "agreement-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const repo = new GitMemoryRepo({ dir, agentId: author.agentId })
  await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content: legacy }] })
  return repo
}

test("3.9 and 3.15 reading is side-effect free and caches the calculation by both committed blobs and threshold", async () => {
  // given
  const repo = await fixture()
  const start = await readLedger(repo)
  expect(start.rows).toMatchObject([{ by: "human", n: 2, text: "Ask" }])
  expect(start.picture).toBe(legacy)
  expect(start.log).toBeUndefined()
  expect((await repo.status()).trim()).toBe("")
  // when
  await changeLedger(repo, author, (ops) => decideCommand(ops, command, 1))
  const changed = await readLedger(repo)
  await writeFile(join(repo.dir, "other"), "unrelated")
  await repo.commitWrite(["other"], "other", author)
  // then
  const read = repo.pathState.readBlobBytes.bind(repo.pathState)
  repo.pathState.readBlobBytes = async () => {
    throw new Error("cache miss")
  }
  expect(await readLedger(repo)).toEqual(changed)
  repo.pathState.readBlobBytes = read
  expect(changed.ops.map((op) => op.op)).toEqual(["seen", "add"])
  expect((await readLedger(repo, "HEAD", { threshold: 2 })).rows.find((row) => row.text === "Ask")?.status).toBe(
    "needs-human",
  )
  await writeFile(join(repo.dir, AGREEMENTS_PATH), legacy)
  await repo.commitWrite([AGREEMENTS_PATH], "old version", author)
  expect((await readLedger(repo)).picture).toBe(legacy)
  await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), changed.log + "future\n")
  await repo.commitWrite([AGREEMENTS_LOG_PATH], "future", author)
  expect((await readLedger(repo)).bad).toEqual([3])
})

test.each([AGREEMENTS_LOG_PATH, AGREEMENTS_PATH])("3.10 reruns the decision after %s moves", async (path) => {
  // given
  const repo = await fixture()
  const remote = line({ op: "add", id: "eeeeeeeeee", t: 7, text: "Ask", scope: "global" }) + "\n"
  let calls = 0
  // when
  await changeLedger(repo, author, async (ops) => {
    if (++calls === 1)
      await writeFile(join(repo.dir, path), path === AGREEMENTS_PATH ? legacy.replace("Ask", "Wait") : remote)
    return decideCommand(ops, command, 2)
  })
  // then
  const result = await readLedger(repo)
  expect(calls).toBe(2)
  expect(result.rows.map((row) => row.text)).toContain(path === AGREEMENTS_PATH ? "Wait" : "Ask")
  if (path === AGREEMENTS_LOG_PATH) expect(result.log?.startsWith(remote)).toBe(true)
  expect((await repo.status()).trim()).toBe("")
})

test("S4 a failed command leaves neither an operation nor EVENTs", async () => {
  // given
  const repo = await fixture()
  const git = repo.git.run.bind(repo.git)
  repo.git.run = async (args, ...options) => {
    if (!args.includes("update-ref")) return git(args, ...options)
    throw new Error("interrupted")
  }
  const message = { op: "breach", source: { sessionId: "s", messageId: "m" }, sentAt: 1, id: "1234567890" } as const
  // when
  await expect(
    changeLedger(repo, author, (ops) => decideMessage(ops, message, { threshold: 3, limit: 1 })),
  ).rejects.toThrow("interrupted")
  repo.git.run = git
  await changeLedger(repo, author, (ops) => decideCommand(ops, command, 2))
  // then
  const result = await readLedger(repo)
  expect(result.rows.find((row) => row.text === "Ask")?.n).toBe(2)
  expect(result.picture).not.toContain("<!-- agreement-event:")
  expect(result.ops.map((op) => op.op)).toEqual(["seen", "add"])
})

test("3.12 a proposal and flag remain separate episodes across unrelated ledger writes", async () => {
  // given
  const repo = await fixture()
  const current = async () => episodes(await readLedger(repo, "HEAD", { threshold: 1 }))
  await changeLedger(repo, author, (ops) =>
    decideMessage(
      ops,
      {
        op: "propose",
        source: { sessionId: "s", messageId: "m" },
        sentAt: 5,
        id: "1234567890",
        reason: "old",
      },
      { threshold: 1, limit: 2 },
    ),
  )
  const before = await current()
  // when
  await changeLedger(repo, author, (ops) => decideCommand(ops, command, 6))
  const after = await current()
  // then
  expect(before.map((item) => item.kind).sort()).toEqual(["flag", "proposal"])
  expect(after.map((item) => item.key)).toEqual(before.map((item) => item.key))
  expect(new Set(after.map((item) => item.key)).size).toBe(2)
})

test.each([1, 2, 3, 4])("S2 and S3 finish a committed command after interruption at setter %i", async (step) => {
  // given
  const repo = await fixture()
  const index = repo.pathState.writeIndexIfIdentity.bind(repo.pathState)
  const work = repo.pathState.writeWorktreeIfIdentity.bind(repo.pathState)
  let count = 0
  const interrupt = () => {
    if (++count === step) throw new Error("writer stopped")
  }
  repo.pathState.writeIndexIfIdentity = async (...args) => {
    interrupt()
    return index(...args)
  }
  repo.pathState.writeWorktreeIfIdentity = async (...args) => {
    interrupt()
    return work(...args)
  }
  // when
  const written = await changeLedger(repo, author, (ops) => decideCommand(ops, command, 1))
  expect(count).toBe(step)
  if (!written.sha) throw Error("missing ledger commit")
  expect(await repo.head()).toBe(written.sha)
  const restart = new GitMemoryRepo({ dir: repo.dir, agentId: author.agentId })
  await changeLedger(restart, author, (ops) => decideCommand(ops, { op: "retire", id: "1234567890" }, 2))
  // then
  const result = await readLedger(restart)
  expect(result.rows).toMatchObject([{ text: command.text }])
  expect(result.retired).toMatchObject([{ text: "Ask" }])
  expect(result.ops.map((op) => op.op)).toEqual(["seen", "add", "retire"])
  expect((await restart.status()).trim()).toBe("")
})

test("3.10 a HEAD change before update-ref requires a new decision", async () => {
  // given
  const repo = await fixture()
  const git = repo.git.run.bind(repo.git)
  let changed = false
  let decisions = 0
  repo.git.run = async (args, ...options) => {
    if (!changed && args.includes("update-ref")) {
      changed = true
      await writeFile(join(repo.dir, "other"), "remote")
      await repo.commitWrite(["other"], "remote", author)
    }
    return git(args, ...options)
  }
  // when
  await changeLedger(repo, author, (ops) => decideCommand(ops, command, ++decisions))
  // then
  expect(decisions).toBe(2)
  expect(await repo.show("HEAD", "other")).toBe("remote")
  expect((await readLedger(repo)).ops.filter((op) => op.op === "add")).toMatchObject([{ t: 2 }])
})
