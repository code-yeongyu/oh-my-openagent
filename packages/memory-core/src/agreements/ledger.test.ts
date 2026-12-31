import { expect, onTestFinished, test } from "bun:test"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mkdtemp, rm, writeFile } from "../fs/resilient"
import { GitMemoryRepo } from "../git"
import { decideCommand, decideMessage } from "./decide"
import { readLedger, changeLedger } from "./ledger"
import { AGREEMENTS_LOG_PATH, line } from "./ops"
import { AGREEMENTS_PATH } from "./types"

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
  expect(await readLedger(repo)).toBe(changed)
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

test("3.11 a failed command is recovered before the next command, with its EVENTs", async () => {
  // given
  const repo = await fixture()
  const commit = repo.commitPrepared.bind(repo)
  repo.commitPrepared = async () => {
    throw new Error("interrupted")
  }
  const message = { op: "breach", source: { sessionId: "s", messageId: "m" }, sentAt: 1, id: "1234567890" } as const
  // when
  await expect(
    changeLedger(repo, author, (ops) => decideMessage(ops, message, { threshold: 3, limit: 1 })),
  ).rejects.toThrow("interrupted")
  repo.commitPrepared = commit
  await changeLedger(repo, author, (ops) => decideCommand(ops, command, 2))
  // then
  const result = await readLedger(repo)
  expect(result.rows.find((row) => row.text === "Ask")?.n).toBe(3)
  expect(result.picture?.match(/<!-- agreement-event:/g)).toHaveLength(2)
  expect(result.ops.map((op) => op.op)).toEqual(["seen", "breach", "add"])
})

test("3.12 a device records only delivered episodes, grouped by text, even after restarting", async () => {
  // given
  const repo = await fixture()
  const { deliverAgreementNotices } = await import("./notices")
  const options = {
    locksDir: join(repo.dir, ".git", "locks"),
    noticesDir: join(repo.dir, ".git", "notices"),
    threshold: 1,
  }
  const groups: string[][] = []
  const deliver = () =>
    deliverAgreementNotices(repo, {
      ...options,
      tell: (group) => {
        groups.push(group.map((item) => item.kind).sort())
        return group.filter((item) => groups.length > 1 || item.kind === "proposal")
      },
    })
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
  // when
  await deliver()
  await deliver()
  await deliver()
  // then
  expect(groups).toEqual([["flag", "proposal"], ["flag"]])
  await deliverAgreementNotices(repo, {
    ...options,
    noticesDir: options.noticesDir + "2",
    tell: (group) => {
      groups.push(group.map((item) => item.kind).sort())
      return group
    },
  })
  expect(groups[2]).toEqual(["flag", "proposal"])
})
