import { afterAll, afterEach, expect, test } from "bun:test"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { awaitWithinTestBudget } from "../../../../../test-support/test-deadline"
import { LOCAL_DEBOUNCE_MS, POLL_MS } from "../engine/engine"
import { GIT_TEST_TIMEOUT, ManualClock } from "../engine/engine-harness.test-support.ts"
import { removeWorldStateDirs } from "../recovery/testing/world.test-support.ts"
import { twoMembers } from "./testing/two-members.test-support.ts"

// The memory-sync definition of done (#10178), engine half: two signed-in member devices, each running the production
// engine over the production account session, deliver a memory write to each other within 5 s, woken by the account
// event stream. Time is a virtual clock that is never moved past the sender's debounce, so the 10 s poll cannot be what
// delivers. The event-woken receive follows lane A1's #14476 composition probe.

const DELIVERY_BUDGET_MS = 5_000
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
})
afterAll(removeWorldStateDirs)

async function connectedPair(name: string) {
  const clock = new ManualClock()
  const lines = new Map<string, string[]>()
  const connected = new Map<string, () => void>()
  const streams = ["a", "b"].map(
    (label) => new Promise<void>((resolve) => connected.set(label, resolve)),
  )
  const [a, b] = await twoMembers(name, cleanup, {
    stream: true,
    clock,
    log: (label) => (line) => {
      lines.set(label, [...(lines.get(label) ?? []), line])
      if (line === "sync event stream connected") connected.get(label)?.()
    },
  })
  return { a, b, clock, lines, streams }
}

test(
  "#given two signed-in members on the event stream #when each writes a memory #then the other applies it within 5 s of virtual time, woken by the event and never by the poll",
  async () => {
    const { a, b, clock, lines, streams } = await connectedPair("acct-dod-both-ways")
    expect([await a.sync.status(), await b.sync.status()]).toEqual([{ kind: "never_synced" }, { kind: "never_synced" }])

    const started = [a.sync.engine.nextCycle(), b.sync.engine.nextCycle()]
    a.sync.engine.start()
    b.sync.engine.start()
    await awaitWithinTestBudget(Promise.all(started), "both start cycles")
    await awaitWithinTestBudget(Promise.all(streams), "both event streams connected")
    expect((await a.sync.status()).kind).toBe("synced")
    expect((await b.sync.status()).kind).toBe("synced")
    const startedAt = clock.now()

    const deliver = async (
      from: typeof a,
      to: typeof b,
      text: string,
    ): Promise<void> => {
      const cyclesBefore = to.sync.engine.cyclesRun
      const sent = from.sync.engine.nextCycle()
      const received = to.sync.engine.nextCycle()
      await writeFile(join(from.repo, "note.md"), text)
      from.sync.notifyLocalCommit()
      clock.advance(LOCAL_DEBOUNCE_MS)
      await awaitWithinTestBudget(sent, "the sender's push after its debounce")
      await awaitWithinTestBudget(received, "the receiver's event-woken cycle")
      expect(await readFile(join(to.repo, "note.md"), "utf8")).toBe(text)
      expect(to.sync.engine.cyclesRun).toBe(cyclesBefore + 1)
    }

    const head = "---\ndescription: synced\n---\n"
    await deliver(a, b, `${head}written on the owner\n`)
    await deliver(b, a, `${head}written on the owner\nanswered on the second device\n`)

    const elapsed = clock.now() - startedAt
    expect(elapsed).toBeLessThanOrEqual(DELIVERY_BUDGET_MS)
    expect(elapsed).toBeLessThan(POLL_MS)
    for (const label of ["a", "b"])
      expect((lines.get(label) ?? []).filter((line) => line.startsWith("sync event stream"))).toEqual([
        "sync event stream connected",
      ])
    expect((await a.sync.status()).kind).toBe("synced")
    expect((await b.sync.status()).kind).toBe("synced")
  },
  GIT_TEST_TIMEOUT * 3,
)

test("#given an entry the receiver refuses #when it pulls #then its engine reports paused at that entry", async () => {
  const [a, b, server] = await twoMembers("acct-dod-paused", cleanup)
  await writeFile(join(a.repo, "x.md"), "---\ndescription: synced\n---\nx\n")
  expect((await a.sync.engine.runCycle()).pushed).toBe(true)
  const { applied: seq } = await a.sync.engine.state()
  const stored = server.objectOf(seq)
  if (stored === undefined) throw new Error(`no stored object at seq ${seq}`)
  const tampered = new Uint8Array(stored)
  tampered[tampered.length - 1] = (tampered.at(-1) ?? 0) ^ 1
  server.replaceObject(seq, tampered)

  await b.sync.engine.runCycle()
  expect(await b.sync.status()).toMatchObject({ kind: "paused", seq })
})
