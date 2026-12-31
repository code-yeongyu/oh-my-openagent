import { expect, onTestFinished, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { decode, encode } from "./row-fields"
import { randomUUID } from "node:crypto"
import { planFactsMutation } from "../facts/mutation-plan"
import { applyFactsRecovery } from "../facts/recovery"
import { GitMemoryRepo } from "../git"
import { makeDevice } from "../sync/engine/engine-harness.test-support"
import { FakeSyncServer } from "../sync/engine/fake-server.test-support"
import { decideCommand, decideMessage } from "./decide"
import { changeLedger, readLedger } from "./ledger"
import { AGREEMENTS_LOG_PATH } from "./ops"
import { AGREEMENTS_PATH } from "./types"

const author = { agentId: "fixture", authorName: "Fixture" }
const id = "1234567890"
const second = "bbbbbbbbbb"
const t = Date.parse("2026-12-01T01:00:00Z")
// Both release tags share the same format.ts, ledger-file.ts and EVENT grammar.
const released = [
  "---",
  "description: Working agreements and their recorded counts",
  "---",
  "- [global] Ask <!-- id: 1234567890; by: human; n: 1; since: 2026-01-01; last: 2026-01-02; status: active -->",
  "- [project] Check <!-- id: bbbbbbbbbb; by: agent; n: 0; since: 2026-01-02; last: 2026-01-02; status: active -->",
  "<!-- agreement-event: " + "a".repeat(64) + " -->",
  "",
].join("\n")

async function stores(seed = true) {
  const server = new FakeSyncServer()
  const open = async (name: string) => {
    const device = await makeDevice(server, name, undefined, { realStore: true })
    onTestFinished(() => device.dispose())
    const repo = new GitMemoryRepo({ dir: device.repo.root, agentId: name })
    return { device, repo }
  }
  const a = await open("a")
  const b = await open("b")
  const sync = async () => {
    for (const store of [a, b, a, b])
      expect(await store.device.engine.runCycle()).toMatchObject({ refused: 0, rejectedItems: 0, held: [] })
  }
  if (seed) {
    await a.device.write(AGREEMENTS_PATH, released)
    await a.repo.commitWrite([AGREEMENTS_PATH], "released ledger", author)
    await sync()
  }
  return { a: a.repo, b: b.repo, sync }
}

test("3.9 v5.1.206 and v5.1.207 concurrent migration and 3.6 concurrent add, drop, retire, breach and ack converge", async () => {
  // given
  const { a, b, sync } = await stores()
  for (const repo of [a, b]) {
    const ledger = await readLedger(repo)
    expect(ledger.picture).toBe(released)
    expect(ledger.log).toBeUndefined()
    expect(ledger.rows.map((row) => row.n)).toEqual([1, 0])
  }
  // when
  const add = { op: "add", scope: "global", text: "New" } as const
  await changeLedger(a, author, (ops) => decideCommand(ops, add, t))
  await changeLedger(b, author, (ops) => decideCommand(ops, add, t))
  await changeLedger(a, author, (ops) => decideCommand(ops, { op: "drop", id: second }, t + 1))
  await changeLedger(b, author, (ops) => decideCommand(ops, { op: "retire", id: second }, t + 2))
  await changeLedger(a, author, (ops) => decideCommand(ops, { op: "ack", id }, t + 3))
  await changeLedger(b, author, (ops) =>
    decideMessage(
      ops,
      {
        op: "breach",
        id,
        sentAt: t + 2,
        source: { sessionId: "s", messageId: "new" },
      },
      { threshold: 1, limit: 128 },
    ),
  )
  await sync()
  // then
  const left = await readLedger(a)
  const right = await readLedger(b)
  expect(right.log).toBe(left.log)
  expect(right.rows).toEqual(left.rows)
  expect(right.retired).toEqual(left.retired)
  expect(left.ops.filter((op) => op.op === "seen")).toHaveLength(2)
  expect(left.ops.filter((op) => op.op === "used")).toHaveLength(1)
  expect(left.rows.find((row) => row.text === "New")?.ids).toHaveLength(2)
  expect(left.rows.find((row) => row.id === id)?.n).toBe(1)
  expect(left.retired.map((row) => row.id)).toEqual([second])
  await changeLedger(a, author, (ops) => decideCommand(ops, { op: "ack", id }, t + 4))
  expect((await readLedger(a)).ops.filter((op) => op.op === "seen")).toHaveLength(2)
})

test("3.11 a real sync after the log write and before the picture write keeps both devices' operations", async () => {
  // given
  const { a, b, sync } = await stores()
  const batch = {
    batchId: randomUUID(),
    records: [],
    agreements: [
      {
        action: "reaffirm" as const,
        id,
        date: "2026-12-01",
        source: { sessionId: "s", messageId: "breach", sentAt: new Date(t).toISOString() },
      },
    ],
  }
  const plan = await planFactsMutation(a, batch, undefined)
  for (const entry of plan.paths) await a.pathState.setIndex(entry.path, entry.post.index)
  const log = plan.paths.find((entry) => entry.path === AGREEMENTS_LOG_PATH)
  if (!log) throw new Error("Missing log")
  await a.pathState.writeWorktree(log.path, log.post.worktree)
  // when
  await changeLedger(b, author, (ops) => decideCommand(ops, { op: "ack", id }, t + 3))
  await sync()
  const result = await applyFactsRecovery(a, plan, 1, author)
  await sync()
  // then
  expect(result.outcome).toBe("committed")
  const left = await readLedger(a)
  expect(left.ops.map((op) => op.op).sort()).toEqual(["ack", "breach", "seen", "seen", "used"])
  expect(left.rows.find((row) => row.id === id)?.n).toBe(1)
  expect(left.picture?.match(/<!-- agreement-event:/g)).toHaveLength(3)
  expect((await readLedger(b)).rows).toEqual(left.rows)
})

test("C4.6 the v5.1.206 and v5.1.207 count rewrite survives sync without changing fields or importing its count", async () => {
  // given
  const { a, b, sync } = await stores(false)
  const fields = { text: "Review", about: "docs", except: ["drafts", "notes"], until: "2099-01-01" }
  const text = encode(fields)
  const policy = { threshold: 3, limit: 128 }
  const message = {
    op: "instruction",
    text,
    scope: "project",
    sentAt: t,
    source: { sessionId: "s", messageId: "instruction" },
    speaker: "person",
  } as const
  await changeLedger(a, author, (ops) => decideMessage(ops, message, policy))
  await sync()
  const before = (await readLedger(b)).picture
  // Both tags produced these exact bytes for a reaffirm on December 2.
  const after = [
    "---",
    "description: Working agreements and their recorded counts",
    "---",
    '- [project] Review [about "docs"] [except "drafts" "notes"] [until 2099-01-01] <!-- id: e06ea83ddd; by: agent; n: 1; since: 2026-12-01; last: 2026-12-02; status: active -->',
    "<!-- agreement-id: e06ea83ddd -->",
    "<!-- agreement-event: 892770753ce761e926807ea25d11756f06c37481355791f7649da73fb8da2ca5 -->",
    "<!-- agreement-event: d4eba864d4da2f10c4e573fd061277a83123de9692d9b57e1b4e2355e9c89186 -->",
    "<!-- agreement-event: f2bbd50219bd962da05412e0d4d30194668e31fd78090374f63b8016d4df1dd4 -->",
    "",
  ].join("\n")
  expect(before).toBe(
    after
      .replace("n: 1;", "n: 0;")
      .replace("12-02", "12-01")
      .replace(/<!-- agreement-event: .*?-->\n/, ""),
  )
  // when
  await writeFile(join(b.dir, AGREEMENTS_PATH), after)
  await b.commitWrite([AGREEMENTS_PATH], "released count", author)
  await sync()
  const back = await readLedger(a)
  expect(back.picture).toBe(after)
  expect(back.rows[0]).toMatchObject({ text, n: 0 })
  await changeLedger(a, author, (ops) =>
    decideMessage(
      ops,
      { op: "breach", id: "e06ea83ddd", sentAt: t + 1, source: { sessionId: "s", messageId: "next" } },
      policy,
    ),
  )
  await sync()
  // then
  const view = await readLedger(b)
  expect(view.rows).toEqual([expect.objectContaining({ text, n: 1 })])
  expect(decode(view.rows[0]?.text ?? "")).toEqual(fields)
  expect(view.ops.filter((o) => o.op === "source")).toEqual([expect.objectContaining({ speaker: "person" })])
  expect(view.picture).toContain(text)
})
