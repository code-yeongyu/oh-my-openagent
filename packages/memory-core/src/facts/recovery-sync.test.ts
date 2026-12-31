import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { author, command, date, devices, id, interrupt, mixed, note } from "../agreements/devices.test-support"
import { readLedger } from "../agreements/ledger"
import { ledgerPaths } from "../agreements/types"
import { applyFactsBatch } from "./extraction"
import { planFactsMutation } from "./mutation-plan"
import { applyFactsRecovery } from "./recovery"
import { releasedPlanner } from "./released-planner.test-support"

for (const tag of ["v5.1.206", "v5.1.207"]) {
  test("3.11 and 3.9 " + tag + " stale instruction cannot undo a known drop", async () => {
    // given
    const { a, b, sync } = await devices()
    const plan = await releasedPlanner(tag)
    const text = "No deploy"
    const pending = await plan(
      a,
      {
        batchId: randomUUID(),
        records: [],
        agreements: [{ action: "new", text, applies: "global", date, source: { sessionId: "s", messageId: "old" } }],
      },
      undefined,
    )
    await command(b, { op: "add", scope: "global", text })
    const rule = (await readLedger(b)).rows.find((row) => row.text === text)
    if (!rule) throw Error("missing rule")
    await command(b, { op: "drop", id: rule.id })
    // when
    await sync()
    await applyFactsRecovery(a, pending, 1, author)
    // then
    expect((await readLedger(a)).rows.map((row) => row.text)).toEqual(["Build"])
  })

  test("3.11 " + tag + " sync already incorporated a released note", async () => {
    // given
    const { a, b, sync } = await devices()
    const plan = await releasedPlanner(tag)
    const batch = {
      ...mixed("Fact one"),
      agreements: [{ action: "reaffirm" as const, id, date, source: { sessionId: "s", messageId: "old" } }],
    }
    const pending = await plan(a, batch, undefined)
    for (const entry of pending.paths) await a.pathState.setIndex(entry.path, entry.post.index)
    for (const entry of pending.paths) await a.pathState.writeWorktree(entry.path, entry.post.worktree)
    const path = pending.paths.find((p) => !ledgerPaths.includes(p.path))?.path
    if (!path) throw Error("missing note")
    await applyFactsBatch(b, { batchId: randomUUID(), records: [note("Fact two")] }, author)
    // when
    await sync()
    expect(await a.show("HEAD", path)).toContain("Fact one")
    await applyFactsRecovery(a, pending, 2, author, { batch })
    // then
    expect((await a.show("HEAD", path)).match(/Fact one/g)).toHaveLength(1)
    expect(await a.show("HEAD", path)).toContain("Fact two")
    expect((await readLedger(a)).rows[0]?.n).toBe(3)
  })
}

test.each(["HEAD", "index", "agreements.ops"])(
  "3b sync after %s must settle before capturing a mixed write",
  async (step) => {
    // given
    const { a, b, sync } = await devices()
    const batch = mixed("Fact one")
    const plan = await planFactsMutation(a, batch, undefined)
    const path = plan.paths.find((p) => !ledgerPaths.includes(p.path))?.path
    if (!path) throw Error("missing note")
    interrupt(a, step)
    await expect(applyFactsRecovery(a, plan, 2, author, { batch })).rejects.toThrow("power cut")
    await command(b, { op: "add", scope: "global", text: "Other" })
    await applyFactsBatch(b, { batchId: randomUUID(), records: [note("Fact two")] }, author)
    // when
    await sync()
    await applyFactsRecovery(a, plan, 2, author, { batch })
    // then
    for (const repo of [b, a]) {
      expect((await readLedger(repo)).rows.find((row) => row.id === id)?.n).toBe(3)
      const body = await repo.show("HEAD", path)
      expect(body.match(/Fact one/g)).toHaveLength(1)
      expect(body.match(/Fact two/g)).toHaveLength(1)
    }
  },
)

test("3b a retirement survives sync before the next read and facts write", async () => {
  // given
  const { a, b, sync } = await devices()
  interrupt(a, "HEAD")
  await expect(command(a, { op: "retire", id })).rejects.toThrow("power cut")
  await command(b, { op: "add", scope: "global", text: "Other" })
  // when
  await sync()
  const list = await readLedger(a)
  await applyFactsBatch(a, mixed("Fact"), author)
  // then
  expect(list.retired).toMatchObject([{ id }])
  expect((await readLedger(a)).retired).toMatchObject([{ id, n: 2 }])
})

test.each(["v5.1.206", "v5.1.207"])("3b %s plan interrupted after publication must survive sync", async (tag) => {
  // given
  const { a, b, sync } = await devices()
  const plan = await releasedPlanner(tag)
  const batch = {
    ...mixed("Fact one"),
    agreements: [{ action: "reaffirm" as const, id, date, source: { sessionId: "s", messageId: "old" } }],
  }
  const pending = await plan(a, batch, undefined)
  const path = pending.paths.find((p) => !ledgerPaths.includes(p.path))?.path
  if (!path) throw Error("missing note")
  interrupt(a, "HEAD")
  await expect(applyFactsRecovery(a, pending, 2, author, { batch })).rejects.toThrow("power cut")
  await command(b, { op: "add", scope: "global", text: "Other" })
  await applyFactsBatch(b, { batchId: randomUUID(), records: [note("Fact two")] }, author)
  // when
  await sync()
  await applyFactsRecovery(a, pending, 2, author, { batch })
  // then
  for (const repo of [b, a]) {
    expect((await readLedger(repo)).rows.find((row) => row.id === id)?.n).toBe(3)
    const body = await repo.show("HEAD", path)
    expect(body.match(/Fact one/g)).toHaveLength(1)
    expect(body.match(/Fact two/g)).toHaveLength(1)
  }
})
