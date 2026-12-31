import { describe, expect, test } from "bun:test"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"

import type { ReservedRun } from "@oh-my-opencode/memory-core"

import { budgetFixture, note } from "./dream-trigger-budget.test-support"
import { fireDream } from "./dream-trigger-fire"
import { NOW_MS, fixture, triggerSettings } from "./dream-trigger.test-support"

describe("pressure dream origin", () => {
  test("#given no unreflected transcripts #when pressure fires past spacing #then it attempts one reservation through the shared store", async () => {
    const reservations: ReservedRun["request"][] = []
    const run: ReservedRun = {
      runId: "run-pressure",
      request: {
        trigger: "dream",
        origin: "pressure",
        conversationIds: [],
        snapshots: [],
      },
    }
    const f = await fixture({
      conversationText: null,
      reservationStore: {
        readState: async () => ({}),
        tryReserve: async (request) => {
          reservations.push(request)
          return { status: "active", run }
        },
      },
    })

    const outcome = await fireDream({
      session: f.session,
      origin: "pressure",
      settings: triggerSettings(),
      request: {},
      now: () => NOW_MS,
      warnLaunchFailure: () => {},
    })

    expect(outcome).toEqual({ fired: true, runId: "run-pressure", status: "active" })
    expect(reservations).toEqual([
      {
        trigger: "dream",
        origin: "pressure",
        conversationIds: [],
        snapshots: [],
      },
    ])
    expect(f.launches).toEqual([run])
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

test.each(["complete", "recover", "manual"])(
  "#given pending pressure #when promoting via %s #then only other work launches",
  async (mode) => {
    // given
    const f = await budgetFixture()
    await f.check()
    if (mode === "recover") {
      await f.finish()
      await f.commit("system/100.md", note(110))
      await f.manual()
    }
    expect((await f.pressure()).status).toBe("pending")
    if (mode === "manual") await f.manual()
    // when
    if (mode === "recover") {
      await f.commit("system/100.md", note(100))
      const { active } = await f.store.readState()
      if (!active) throw new Error("Missing active run")
      await f.store.complete(active.runId, "failed", { deferPending: true })
      expect(await f.store.promotePending()).toBeUndefined()
    } else {
      const result = await f.finish()
      expect(result?.launch?.request.origin).toBe(mode === "manual" ? "manual" : undefined)
    }
    // then
    const current = await f.store.readState()
    expect(current.pending).toBeUndefined()
    expect(current.active?.request.origin).toBe(mode === "manual" ? "manual" : undefined)
    expect(await f.pressure()).toEqual({ status: "unchanged_system" })
  },
)
