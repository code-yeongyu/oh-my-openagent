import { describe, expect, spyOn, test } from "bun:test"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { budgetFixture, note } from "./dream-trigger-budget.test-support"
import { CONVERSATION, NOW_MS, fixture } from "./dream-trigger.test-support"

describe("pressure dream origin", () => {
  test("#given no unreflected transcripts #when pressure fires past spacing #then it attempts one reservation through the shared store", async () => {
    // given
    const f = await fixture({ conversationText: null })
    const reserve = spyOn(f.store, "tryReserve")
    // when
    const outcome = await f.wiring.requestPressureDream(CONVERSATION)
    // then
    expect(outcome).toEqual({ fired: true, runId: "run-1", status: "active" })
    expect(reserve).toHaveBeenCalledTimes(1)
    const { active } = await f.store.readState()
    if (!active) throw new Error("Missing pressure reservation")
    expect(f.launches).toEqual([active])
    expect(f.launches[0]?.request).toEqual({ trigger: "dream", origin: "pressure", conversationIds: [], snapshots: [] })
  })

  test("#given a pressure miss #when the same tree recurs #then only a different system tree permits another run", async () => {
    // given a legacy state file and a pressure dream with nothing to move
    const f = await budgetFixture()
    const base = await f.repo.head()
    expect(await f.check()).toMatchObject({ fired: true })
    expect(await f.finish()).toMatchObject({ outcome: "no_changes", reason: "budget_not_met" })
    expect(await f.repo.head()).toBe(base)
    expect(await f.repo.status()).toBe("")

    // when time passes, a reference changes, and a system edit is reverted
    f.advance(2)
    expect(await f.check()).toMatchObject({ fired: false, rejection: "unchanged_system" })
    await mkdir(join(f.paths.repo, "reference"), { recursive: true })
    await f.commit("reference/other.md", note(180))
    await f.manual()
    await f.finish()
    f.advance(24 * 365)
    expect(await f.check()).toMatchObject({ fired: false, rejection: "unchanged_system" })
    await f.commit("system/100.md", note(110))
    await f.commit("system/100.md", note(100))
    expect(await f.check()).toMatchObject({ fired: false, rejection: "unchanged_system" })
    expect(f.launches).toHaveLength(1)

    // then a real change permits one more run, and its merged tree owns the next miss
    await f.commit("system/100.md", note(120))
    expect(await f.check()).toMatchObject({ fired: true })
    expect(await f.finish((dir) => writeFile(join(dir, "system/new.md"), note(150)))).toMatchObject({
      outcome: "merged",
      reason: "budget_not_met",
    })
    f.advance(24 * 365)
    expect(await f.check()).toMatchObject({ fired: false, rejection: "unchanged_system" })
    expect(f.launches).toHaveLength(2)
  })
})

test("#given whole notes move below target #when an earlier missed tree returns #then its miss still applies", async () => {
  // given
  const f = await budgetFixture()
  await f.check()
  await f.finish()
  f.advance(3)
  expect(await f.check()).toMatchObject({ fired: false, rejection: "unchanged_system" })
  await f.commit("system/100.md", note(105))
  f.advance(3)
  expect(await f.check()).toMatchObject({ fired: true })

  // when
  const result = await f.finish(async (dir) => {
    await mkdir(join(dir, "reference"), { recursive: true })
    for (const size of [400, 300]) {
      await rename(join(dir, "system", `${size}.md`), join(dir, "reference", `${size}.md`))
    }
  })

  // then
  expect(result?.outcome).toBe("merged")
  expect(result?.reason).toBeUndefined()
  expect(await f.repo.show("HEAD", "reference/400.md")).toBe(note(400))
  await f.commit("system/100.md", note(100))
  await f.commit("system/400.md", note(400))
  await f.commit("system/300.md", note(300))
  f.advance(3)
  expect(await f.check()).toMatchObject({ fired: false, rejection: "unchanged_system" })
})

test("#given two missed trees #when the first returns after a legacy state write #then reservation refuses it", async () => {
  // given
  const f = await budgetFixture()
  await f.check()
  await f.finish()
  await f.commit("system/100.md", note(120))
  f.advance(2)
  await f.check()
  await f.finish()

  // when
  await f.commit("system/100.md", note(100))
  const state = join(f.paths.runtime, "dream", "state.json")
  const keys = Object.keys(JSON.parse(await readFile(state, "utf8"))).sort()
  await writeFile(state, JSON.stringify({ last_dream_at: new Date(NOW_MS).toISOString(), lastRunId: "legacy" }))
  f.advance(2)

  // then
  expect(await f.check()).toMatchObject({ fired: false, rejection: "unchanged_system" })
  expect(await f.pressure()).toEqual({ status: "unchanged_system" })
  expect(await f.store.readState()).toEqual({})
  expect(keys).toEqual(["lastRunId", "last_dream_at"])
})

test("#given an active reflection #when pressure is busy #then it can retry immediately without a warning or spent run id", async () => {
  // given
  const f = await fixture({ conversationText: null })
  const active = await f.store.tryReserve({ trigger: "manual", conversationIds: [], snapshots: [] })
  if (active.status !== "active") throw new Error("Expected active reflection")
  // when
  const outcome = await f.wiring.requestPressureDream(CONVERSATION)
  // then
  expect(outcome).toEqual({ fired: false, rejection: "busy" })
  expect(await f.store.readState()).toEqual({ active: active.run })
  expect(f.warnings).toEqual([])
  expect(f.launches).toEqual([])
  await f.store.complete(active.run.runId, "no_changes")
  expect(await f.wiring.requestPressureDream(CONVERSATION)).toEqual({ fired: true, status: "active", runId: "run-2" })
  expect(f.launches).toHaveLength(1)
})

test("#given an older queued snapshot #when pressure intervenes #then the journal cursor never goes back", async () => {
  // given
  const f = await budgetFixture()
  const first = { kind: "assistant" as const, messageId: "first", textBlocks: ["one"] }
  await f.journal.reconcile([first])
  const older = await f.journal.captureReflectionSnapshot()
  await f.journal.reconcile([first, { ...first, messageId: "last", textBlocks: ["two"] }])
  const latest = await f.journal.captureReflectionSnapshot()
  if (!older || !latest) throw new Error("Missing snapshots")
  const active = await f.store.tryReserve({
    trigger: "manual",
    conversationIds: ["pending"],
    snapshots: [{ conversationId: "pending", snapshot: latest }],
  })
  if (active.status !== "active") throw new Error("Missing active run")
  await f.store.tryReserve({
    trigger: "step-count",
    conversationIds: ["pending"],
    snapshots: [{ conversationId: "pending", snapshot: older }],
  })
  const before = await f.store.readState()
  // when
  const pressure = await f.pressure()
  const after = await f.store.readState()
  const { launch } = await f.store.complete(active.run.runId, "merged")
  if (launch) await f.store.complete(launch.runId, "merged")
  // then
  expect((await f.journal.getState()).reflected_through_message_id).toBe("last")
  expect(launch).toBeUndefined()
  expect(after).toEqual(before)
  expect(pressure).toEqual({ status: "busy" })
})

test("#given a queued idle dream #when pressure finds active or deferred work #then the idle request stays intact", async () => {
  // given
  const f = await budgetFixture()
  const active = await f.manual()
  if (active.status !== "active") throw new Error("Missing active run")
  await f.journal.reconcile([{ kind: "assistant", messageId: "entry", textBlocks: ["note"] }])
  const snapshot = await f.journal.captureReflectionSnapshot()
  if (!snapshot) throw new Error("Missing snapshot")
  const idle = await f.store.tryReserve({
    trigger: "dream",
    origin: "idle",
    conversationIds: ["pending"],
    snapshots: [{ conversationId: "pending", snapshot }],
  })
  if (idle.status !== "pending") throw new Error("Missing pending dream")
  const file = join(f.paths.reflection, "pending.json")
  const before = await readFile(file, "utf8")
  // when
  const busy = await f.pressure()
  await f.store.complete(active.run.runId, "no_changes", { deferPending: true })
  const deferred = await f.pressure()
  // then
  expect(await readFile(file, "utf8")).toEqual(before)
  expect(await f.store.promotePending()).toMatchObject(idle.run)
  expect([busy, deferred]).toEqual([{ status: "busy" }, { status: "busy" }])
})
