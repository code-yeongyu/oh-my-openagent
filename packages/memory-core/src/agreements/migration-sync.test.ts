import { expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { MemoryBlockCache } from "../compile/cache"
import { syncStores } from "./sync-stores.test-support"
import { decideCommand, decideMessage } from "./decide"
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
  expect((await readLedger(a)).retired[0]?.id).toBe(id)
  expect(target.id).toBe(id)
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
