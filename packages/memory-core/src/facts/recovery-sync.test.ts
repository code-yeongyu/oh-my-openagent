import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import {
  author,
  command,
  date,
  devices,
  id,
  unstageHeldList,
  killWriter,
  mixed,
  note,
} from "../agreements/devices.test-support"
import { parseAgreementEventLine } from "../agreements/events"
import { releasedAgreementId } from "../agreements/format"
import { readLedger } from "../agreements/ledger"
import { AGREEMENTS_PATH, AGREEMENTS_LOG_PATH, ledgerPaths } from "../agreements/types"
import { applyFactsBatch } from "./extraction"
import type { planFactsMutation } from "./mutation-plan"
import { applyFactsRecovery, findFactsBatchReceipt } from "./recovery"

const {
  planFactsMutation: planReleased,
}: { planFactsMutation: typeof planFactsMutation } = require("./fixtures/released-planner.mjs")

test.each(["ordinary plan", "sync"])(
  "S3/S6 recovering a separate released rule preserves a same-word drop before %s",
  async (next) => {
    // given
    const { a, b, sync } = await devices()
    const text = "No deploy"
    const batch = {
      batchId: randomUUID(),
      records: [],
      agreements: [{ action: "new", text, applies: "global", date, source: { sessionId: "s", messageId: "old" } }],
    } as const
    const pending = await planReleased(a, batch, undefined)
    await command(b, { op: "add", scope: "global", text })
    const rule = (await readLedger(b)).rows.find((row) => row.text === text)
    if (!rule) throw Error("missing rule")
    await command(b, { op: "drop", id: rule.id })
    // when
    await sync()
    const log = await a.show("HEAD", AGREEMENTS_LOG_PATH)
    await killWriter(a, "HEAD", { batch, saved: pending })
    expect(await a.status()).toContain(AGREEMENTS_PATH)
    const event = (await a.show("HEAD", AGREEMENTS_PATH))
      .split("\n")
      .find((line) => line.startsWith("<!-- agreement-event:"))
    const ev = event && parseAgreementEventLine(event)
    if (!ev) throw Error("missing released EVENT")
    const released = releasedAgreementId(text)
    const seen = { op: "seen", t: Date.parse(date), id: released, by: "agent", text, scope: "global", n: 1, last: date }
    expect(await a.show("HEAD", AGREEMENTS_LOG_PATH)).toBe(
      log + JSON.stringify({ op: "used", ev }) + "\n" + JSON.stringify(seen) + "\n",
    )
    if (next === "ordinary plan") {
      const paths: string[] = []
      const result = await applyFactsBatch(a, { batchId: randomUUID(), records: [note("After")] }, author, {
        publishRecovery: async (plan) => {
          paths.push(...plan.paths.map((entry) => entry.path))
        },
      })
      expect(result.outcome).toBe("committed")
      expect(paths).toEqual(["notes/facts/2026-12.md"])
      expect(await a.show("HEAD", "notes/facts/2026-12.md")).toContain("After")
      expect((await a.status()).trim()).toBe("")
    }
    await command(b, { op: "add", scope: "global", text: "Remote" })
    await sync()
    // then
    for (const repo of [a, b]) {
      expect(await repo.show("HEAD", AGREEMENTS_PATH)).toContain(event)
      const { rows, rules } = await readLedger(repo)
      expect(rules.get(rule.id)?.state).toBe("gone")
      expect(rules.get(released)).toMatchObject({ state: "live", text, n: 1 })
      expect(rows.map((row) => row.text).sort()).toEqual(["Build", text, "Remote"])
    }
  },
)

test("S6 sync already incorporated a released note", async () => {
  // given
  const { a, b, sync } = await devices()
  const batch = {
    ...mixed("Fact one"),
    agreements: [{ action: "reaffirm" as const, id, date, source: { sessionId: "s", messageId: "old" } }],
  }
  const pending = await planReleased(a, batch, undefined)
  for (const entry of pending.paths) await a.pathState.setIndex(entry.path, entry.post.index)
  for (const entry of pending.paths) await a.pathState.writeWorktree(entry.path, entry.post.worktree)
  const path = pending.paths.find((p) => !ledgerPaths.includes(p.path))?.path
  if (!path) throw Error("missing note")
  await applyFactsBatch(b, { batchId: randomUUID(), records: [note("Fact two")] }, author)
  // when
  await unstageHeldList(a, sync)
  await sync()
  expect(await a.show("HEAD", path)).toContain("Fact one")
  expect((await applyFactsRecovery(a, pending, 2, author)).outcome).toBe("parent_dirty")
  // then
  expect((await a.show("HEAD", path)).match(/Fact one/g)).toHaveLength(1)
  expect(await a.show("HEAD", path)).toContain("Fact two")
  expect((await readLedger(a)).rows[0]?.n).toBe(3)
})

test.each(["HEAD", ...ledgerPaths.flatMap((p) => ["index " + p, "work " + p])])(
  "S3/S5 sync after %s must settle before capturing a mixed write",
  async (step) => {
    // given
    const { a, b, sync } = await devices()
    const batch = mixed("Fact one")
    const path = "notes/facts/2026-12.md"
    await killWriter(a, step, { batch })
    expect(await findFactsBatchReceipt(a, batch.batchId)).toBeUndefined()
    await command(b, { op: "add", scope: "global", text: "Other" })
    await applyFactsBatch(b, { batchId: randomUUID(), records: [note("Fact two")] }, author)
    // when
    await sync()
    expect((await applyFactsBatch(a, batch, author)).outcome).toBe("committed")
    await sync()
    // then
    for (const repo of [b, a]) {
      expect((await readLedger(repo)).rows.find((row) => row.id === id)?.n).toBe(3)
      const body = await repo.show("HEAD", path)
      expect(body.match(/Fact one/g)).toHaveLength(1)
      expect(body.match(/Fact two/g)).toHaveLength(1)
    }
  },
)

test("S3 a retirement survives sync before the next read and facts write", async () => {
  // given
  const { a, b, sync } = await devices()
  const pinned = await a.head()
  if (!pinned) throw Error("no HEAD")
  await killWriter(a, "HEAD", { command: { op: "retire", id } })
  const status = await a.status()
  expect(status.trim()).not.toBe("")
  expect((await readLedger(a, pinned)).rows[0]?.n).toBe(2)
  expect((await readLedger(a)).retired).toMatchObject([{ id }])
  expect(await a.status()).toBe(status)
  await command(b, { op: "add", scope: "global", text: "Other" })
  // when
  await sync()
  const list = await readLedger(a)
  expect((await readLedger(b)).retired).toMatchObject([{ id }])
  await applyFactsBatch(a, mixed("Fact"), author)
  // then
  expect(list.retired).toMatchObject([{ id }])
  expect((await readLedger(a)).retired).toMatchObject([{ id, n: 2 }])
})

test("S6 released plan settles its ledger and leaves moved notes to dev recovery", async () => {
  // given
  const { a, b, sync } = await devices()
  const batch = {
    ...mixed("Fact one"),
    agreements: [{ action: "reaffirm" as const, id, date, source: { sessionId: "s", messageId: "old" } }],
  }
  const pending = await planReleased(a, batch, undefined)
  const path = pending.paths.find((p) => !ledgerPaths.includes(p.path))?.path
  if (!path) throw Error("missing note")
  await killWriter(a, "HEAD", { batch, saved: pending })
  await command(b, { op: "add", scope: "global", text: "Other" })
  await applyFactsBatch(b, { batchId: randomUUID(), records: [note("Fact two")] }, author)
  // when
  await sync()
  expect((await applyFactsRecovery(a, pending, 2, author)).outcome).toBe("parent_dirty")
  expect(await findFactsBatchReceipt(a, batch.batchId)).toBeUndefined()
  // then
  for (const repo of [b, a]) {
    expect((await readLedger(repo)).rows.find((row) => row.id === id)?.n).toBe(3)
    const body = await repo.show("HEAD", path)
    expect(body).not.toContain("Fact one")
    expect(body.match(/Fact two/g)).toHaveLength(1)
  }
})
