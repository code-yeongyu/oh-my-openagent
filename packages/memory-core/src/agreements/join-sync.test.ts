import { expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { applyFactsBatch } from "../facts/extraction"
import { interrupt } from "./devices.test-support"
import { GitMemoryRepo } from "../git"
import { makeDevice } from "../sync/engine/engine-harness.test-support"
import { FakeSyncServer } from "../sync/engine/fake-server.test-support"
import { decideCommand, decideMessage } from "./decide"
import { changeLedger, readLedger } from "./ledger"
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

async function stores() {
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
  await a.device.write(AGREEMENTS_PATH, released)
  await a.repo.commitWrite([AGREEMENTS_PATH], "released ledger", author)
  await sync()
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

test("S3 a real sync between the picture and log writes keeps both devices' operations", async () => {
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
  const stopped = interrupt(a, AGREEMENTS_PATH)
  expect((await applyFactsBatch(a, batch, author)).outcome).toBe("committed")
  stopped()
  // when
  await changeLedger(b, author, (ops) => decideCommand(ops, { op: "ack", id }, t + 3))
  await sync()
  const result = await applyFactsBatch(a, batch, author)
  await sync()
  // then
  expect(result.outcome).toBe("committed")
  const left = await readLedger(a)
  expect(left.ops.map((op) => op.op).sort()).toEqual(["ack", "breach", "seen", "seen", "used"])
  expect(left.rows.find((row) => row.id === id)?.n).toBe(1)
  expect(left.picture?.match(/<!-- agreement-event:/g)).toHaveLength(3)
  expect((await readLedger(b)).rows).toEqual(left.rows)
})
