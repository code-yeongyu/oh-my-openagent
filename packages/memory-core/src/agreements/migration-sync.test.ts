import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { MemoryBlockCache } from "../compile/cache"
import { syncStores } from "./sync-stores.test-support"
import { decideCommand, decideMessage } from "./decide"
import { releasedAgreementId } from "./format"
import { calculate } from "./images"
import { sourceEventKey } from "./events"
import { readLedger, changeLedger } from "./ledger"
import { line } from "./ops"
import { AGREEMENTS_LOG_PATH, AGREEMENTS_PATH } from "./types"

const author = { agentId: "fixture", authorName: "Fixture" }
const header = "---\ndescription: Rules\n---\n"
const text = 'Stop [about "docs"]'
const id = "1c520b6155"
const source = { sessionId: "s", messageId: "m" }

test("a released acknowledgement after an offline retirement cannot create another rule", async () => {
  // given
  const { a, b, sync, write } = await syncStores()
  const picture = header + "- [global] " + text + " <!-- by: human; n: 3 -->\n"
  await write(AGREEMENTS_PATH, picture)
  await a.commitWrite([AGREEMENTS_PATH], "legacy", author)
  await sync()
  const target = (await readLedger(a)).rows[0]
  if (!target) throw Error("missing row")
  // when
  await changeLedger(a, author, (ops) => decideCommand(ops, { op: "retire", id: target.id }, 1))
  // Both released writers assign the first id-less row this id.
  const acked = header + "- [global] " + text + " <!-- id: 1c520b6155; by: human; n: 0; status: active -->\n"
  await writeFile(join(b.dir, AGREEMENTS_PATH), acked)
  await b.commitWrite([AGREEMENTS_PATH], "ack", author)
  await sync()
  // then
  expect(await new MemoryBlockCache().compile(a, "fixture", { agentId: "fixture" })).not.toContain(text)
  expect((await readLedger(a)).retired[0]?.id).toBe("80c7e09257")
  expect(target.id).toBe("80c7e09257")
})

test("a synced source-only log leaves first migration receipts effective", async () => {
  // given
  const { a, b, sync, write } = await syncStores()
  const picture =
    header +
    "- [global] Check <!-- id: " +
    id +
    "; by: human; n: 2 -->\n<!-- agreement-event: " +
    sourceEventKey(id, source) +
    " -->\n"
  await write(AGREEMENTS_PATH, picture)
  await a.commitWrite([AGREEMENTS_PATH], "legacy", author)
  await sync()
  const replay = async () =>
    decideMessage((await readLedger(a)).ops, { op: "breach", id, source, sentAt: 2 }, { limit: 128, threshold: 3 })
  expect((await replay()).ops).toEqual([])
  // when
  await writeFile(
    join(b.dir, AGREEMENTS_LOG_PATH),
    line({ op: "source", t: 1, id: "aaaaaaaaaa", key: "other", speaker: "person" }) + "\n",
  )
  await b.commitWrite([AGREEMENTS_LOG_PATH], "source", author)
  await sync()
  // then
  expect((await replay()).ops).toEqual([])
})

const other = 'Stop [about "docs!"]'
const policy = { limit: 128, threshold: 3 }
const opts = (messageId: string) => ({ sessionId: "s", messageId })
function added(words: string) {
  return `- [global] ${words} <!-- id: 1c520b6155; by: human; n: 0; since: 2026-12-01; status: active -->\n`
}
async function seed(repo: import("../git").GitMemoryRepo, body: string) {
  await writeFile(join(repo.dir, AGREEMENTS_PATH), header + body)
  await repo.commitWrite([AGREEMENTS_PATH], "released", author)
}

test("independent released adds with the same explicit id reach a third device and survive its next write", async () => {
  // given
  const { a, b, sync, third, write } = await syncStores()
  const c = await third()
  await write(AGREEMENTS_PATH, header)
  await a.commitWrite([AGREEMENTS_PATH], "empty", author)
  await sync()
  await c.pull()
  await seed(a, added(text))
  await seed(b, added(other))
  // when
  await sync()
  await c.pull()
  const before = await readLedger(c.repo)
  await changeLedger(c.repo, author, (ops) => decideCommand(ops, { op: "add", scope: "global", text: "Another" }, 1))
  // then
  expect(before.picture).toContain(text)
  expect(before.picture).toContain(other)
  expect(before.rows).toHaveLength(2)
  const after = await readLedger(c.repo)
  expect(after.rows).toHaveLength(3)
  expect(after.picture).toContain(text)
  expect(after.picture).toContain(other)
})

test.each([false, true])("independent migrations preserve breach targets, both rows visible = %s", async (both) => {
  // given
  const { a, b, sync, write } = await syncStores()
  await write(AGREEMENTS_PATH, header)
  await a.commitWrite([AGREEMENTS_PATH], "empty", author)
  await sync()
  const bare = `- [global] ${other} <!-- by: human; n: 5 -->\n`
  const plain = added(text).replace("id: 1c520b6155; ", "")
  await seed(a, both ? plain + bare : added(text))
  await seed(b, both ? bare + plain : added(other))
  // when
  for (const [repo, words] of [
    [a, text],
    [b, other],
  ] as const) {
    const row = (await readLedger(repo)).rows.find((r) => r.text === words)
    if (!row) throw Error("lost target before sync")
    await changeLedger(repo, author, (ops) =>
      decideMessage(
        ops,
        { op: "breach", id: row.id, sentAt: Date.parse("2026-12-02"), source: opts(row.text) },
        policy,
      ),
    )
  }
  await sync()
  // then
  for (const repo of [a, b]) {
    const view = await readLedger(repo)
    expect(view.rules.get("80c7e09257")).toMatchObject({ text, n: 1 })
    expect(view.rules.get("b18d314699")).toMatchObject({ text: other, n: both ? 6 : 1 })
    expect(view.rows).toHaveLength(2)
  }
})

test.each([
  ["about", "docs", "docs!"],
  ["except", "docs", "docs!"],
  ["about", "A", "Ａ"],
])("a bare %s %s and an explicit %s keep their own counts", (field, left, right) => {
  // given
  const words = `Stop [${field} "${left}"]`
  const distinct = `Stop [${field} "${right}"]`
  const released = releasedAgreementId(words)
  const picture = header + `- [global] ${distinct} <!-- by: human; n: 5 -->\n` + added(words).replace(id, released)
  // when
  const view = calculate({ picture, log: undefined }, 3)
  // then
  expect(view.rows.find((row) => row.text === words)).toMatchObject({ n: 0, status: "active" })
  expect(view.rows.find((row) => row.text === distinct)).toMatchObject({ n: 5, status: "needs-human" })
})

test.each(["", '{"op":"future"}\n'])(
  "first migration imports released receipts with or without a source in %j",
  (log) => {
    // given
    const picture =
      header + added(text).replace("n: 0", "n: 2") + `<!-- agreement-event: ${sourceEventKey(id, source)} -->\n`
    for (const extra of ["", line({ op: "source", id: "aaaa000000", key: "other", t: 1, speaker: "person" }) + "\n"]) {
      // when
      const view = calculate({ picture, log: log + extra }, 3)
      const row = view.rows[0]
      if (!row) throw Error("missing rule")
      const result = decideMessage(view.ops, { op: "breach", source, id: row.id, sentAt: 2 }, policy)
      // then
      expect(result.ops).toEqual([])
      expect(row).toMatchObject({ n: 2, status: "active" })
    }
  },
)

test.each(["", '{"op":"future"}\n'])("a released plain row keeps EVENT protection across source sync in %j", (log) => {
  // given
  const picture =
    header +
    `- [global] Check <!-- id: ${id}; by: human; n: 2 -->\n<!-- agreement-event: ${sourceEventKey(id, source)} -->\n`
  for (const extra of ["", line({ op: "source", id: "aaaa000000", key: "other", t: 1, speaker: "person" }) + "\n"]) {
    // when
    const view = calculate({ picture, log: log + extra }, 3)
    const result = decideMessage(view.ops, { op: "breach", source, id, sentAt: 2 }, policy)
    // then
    expect(result.ops).toEqual([])
  }
})
