import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { decode, encode } from "./row-fields"
import { randomUUID } from "node:crypto"
import { syncStores } from "./sync-stores.test-support"
import { applyFactsBatch } from "../facts/extraction"
import { interrupt } from "./devices.test-support"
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

async function stores(seed = true, ...afterwards: Parameters<typeof syncStores>) {
  const stores = await syncStores(...afterwards)
  if (seed) {
    await stores.write(AGREEMENTS_PATH, released)
    await stores.a.commitWrite([AGREEMENTS_PATH], "released ledger", author)
    await stores.sync()
  }
  return stores
}

describe("3.9 v5.1.206 and v5.1.207 concurrent migration and 3.6 concurrent add, drop, retire, breach and ack", () => {
  // One history in steps. Each step has its own time limit, because every ledger write takes seconds on a slow Windows machine.
  let devices: Awaited<ReturnType<typeof stores>>
  const cleanups: (() => Promise<void>)[] = []
  afterAll(async () => {
    for (const dispose of cleanups) await dispose()
  })
  beforeAll(async () => {
    devices = await stores(true, (dispose) => cleanups.push(dispose))
  })
  beforeAll(async () => {
    const { a, b } = devices
    for (const repo of [a, b]) {
      const ledger = await readLedger(repo)
      expect(ledger.picture).toBe(released)
      expect(ledger.log).toBeUndefined()
      expect(ledger.rows.map((row) => row.n)).toEqual([1, 0])
    }
    const add = { op: "add", scope: "global", text: "New" } as const
    await changeLedger(a, author, (ops) => decideCommand(ops, add, t))
    await changeLedger(b, author, (ops) => decideCommand(ops, add, t))
  })
  beforeAll(async () => {
    const { a, b } = devices
    await changeLedger(a, author, (ops) => decideCommand(ops, { op: "drop", id: second }, t + 1))
    await changeLedger(b, author, (ops) => decideCommand(ops, { op: "retire", id: second }, t + 2))
  })
  beforeAll(async () => {
    const { a, b } = devices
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
  })
  beforeAll(() => devices.sync())

  test("converge after a sync", async () => {
    const { a, b } = devices
    const left = await readLedger(a)
    const right = await readLedger(b)
    expect(right.log).toBe(left.log)
    expect(right.rows).toEqual(left.rows)
    expect(right.retired).toEqual(left.retired)
    expect(left.ops.filter((op) => op.op === "seen")).toHaveLength(2)
    expect(left.ops).toContainEqual({ op: "used", ev: "a".repeat(64) })
    expect(new Set(right.ops)).toEqual(new Set(left.ops))
    expect(left.rows.find((row) => row.text === "New")?.ids).toHaveLength(2)
    expect(left.rows.find((row) => row.id === id)?.n).toBe(1)
    expect(left.retired.map((row) => row.id)).toEqual([second])
    await changeLedger(a, author, (ops) => decideCommand(ops, { op: "ack", id }, t + 4))
    expect((await readLedger(a)).ops.filter((op) => op.op === "seen")).toHaveLength(2)
  })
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
  const right = await readLedger(b)
  expect(new Set(right.ops)).toEqual(new Set(left.ops))
  expect(
    left.ops
      .filter((op) => op.op !== "used")
      .map((op) => op.op)
      .sort(),
  ).toEqual(["ack", "breach", "seen", "seen"])
  expect(left.rows.find((row) => row.id === id)?.n).toBe(1)
  expect(left.picture?.match(/<!-- agreement-event:/g)).toHaveLength(3)
  expect(right.rows).toEqual(left.rows)
})

test("C4.6 the v5.1.206 and v5.1.207 count rewrite survives sync without changing fields and imports its count", async () => {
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
    "<!-- agreement-event: 892770753ce761e926807ea25d11756f06c37481355791f7649da73fb8da2ca5 -->",
    "<!-- agreement-event: d4eba864d4da2f10c4e573fd061277a83123de9692d9b57e1b4e2355e9c89186 -->",
    "<!-- agreement-event: f2bbd50219bd962da05412e0d4d30194668e31fd78090374f63b8016d4df1dd4 -->",
    "",
  ].join("\n")
  expect(before).toBe(
    after
      .replace("n: 1;", "n: 0;")
      .replace("status: active -->", "status: active; log: s -->")
      .replace("12-02", "12-01")
      .replace(/<!-- agreement-event: .*?-->\n/, ""),
  )
  // when
  await writeFile(join(b.dir, AGREEMENTS_PATH), after)
  await b.commitWrite([AGREEMENTS_PATH], "released count", author)
  await sync()
  const back = await readLedger(a)
  expect(back.picture).toBe(after)
  expect(back.rows[0]).toMatchObject({ text, n: 1 })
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
  expect(view.rows).toEqual([expect.objectContaining({ text, n: 2 })])
  expect(decode(view.rows[0]?.text ?? "")).toEqual(fields)
  expect(view.ops.filter((o) => o.op === "source")).toEqual([expect.objectContaining({ speaker: "person" })])
  expect(view.picture).toContain(text)
})
