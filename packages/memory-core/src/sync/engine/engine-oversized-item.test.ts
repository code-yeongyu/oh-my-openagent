// One memory file over the batch bound must never stop the device's other items from syncing
// (#12284): it is held back whole, named in the status, and synced once it fits again.

import { afterEach, expect, spyOn, test } from "bun:test"

import { framedRecordBytes } from "../crypto/build"
import { PLAINTEXT_LIMIT } from "../crypto/vendor/sync-format/stream.ts"
import { type Device, makeDevice } from "./engine-harness.test-support"
import { FakeSyncServer } from "./fake-server.test-support"

/** 500 files rendered and committed on the receiver through real git: well past the default per-test bound. */
const LARGE_SET_TIMEOUT = 180_000
const SMALL_SET_TIMEOUT = 60_000

const devices: Device[] = []
afterEach(async () => {
  for (const d of devices.splice(0)) await d.dispose()
}, SMALL_SET_TIMEOUT)

const BIG_KEY = "archive/oversized/big-export.md"
const normalKeys = Array.from({ length: 500 }, (_, n) => `notes/n${String(n).padStart(3, "0")}.md`)
const normalText = (key: string) => `${key} body\n`

test(
  "one file over 8 MiB is held back and the 500 other files still reach the other device, none of it truncated (#12284)",
  async () => {
    const server = new FakeSyncServer()
    const a = await makeDevice(server, "a")
    const b = await makeDevice(server, "b")
    devices.push(a, b)
    for (const key of normalKeys) await a.write(key, normalText(key))
    await a.write(BIG_KEY, `${"x".repeat(PLAINTEXT_LIMIT.ops + 1024 * 1024)}\n`)
    expect(await a.engine.runCycle()).toMatchObject({ pushed: true })
    await b.engine.runCycle()
    const received = await Promise.all(normalKeys.map((key) => b.read(key)))
    expect(received.filter((text, i) => text === normalText(normalKeys[i] ?? "")).length).toBe(500)
    expect(await b.read(BIG_KEY)).toBeNull()
  },
  LARGE_SET_TIMEOUT,
)

test(
  "the held file is named in a shown, typed status on every cycle until it fits, then syncs whole and the status clears",
  async () => {
    const bound = 4096
    const server = new FakeSyncServer()
    let changes = 0
    const a = await makeDevice(server, "a", undefined, {
      realStore: true,
      batchBytes: bound,
      onStatusChange: () => (changes += 1),
    })
    const b = await makeDevice(server, "b", undefined, { realStore: true, batchBytes: bound })
    devices.push(a, b)
    const note = (body: string) => `---\ndescription: note\n---\n${body}`
    await a.write("small.md", note("small\n"))
    await a.write("big.md", note(`${"y".repeat(bound * 2)}\n`))
    const heldAt = a.clock.now()
    await a.engine.runCycle()
    // A hold is not a failure (#12392): every other file synced, so the status keeps the last sync time.
    const held = {
      since: heldAt,
      failure: {
        kind: "oversized_item",
        keys: ["big.md"],
        limitBytes: bound,
        reason: expect.any(String),
        action: expect.stringContaining("big.md"),
      },
    }
    expect(await a.engine.status()).toMatchObject({ kind: "held", at: heldAt, held: { ...held, attempts: 1 } })
    expect(changes).toBe(1)
    a.clock.advance(10_000)
    await a.engine.runCycle()
    expect(await a.engine.status()).toMatchObject({ kind: "held", at: a.clock.now(), held: { ...held, attempts: 2 } })
    expect(changes).toBe(1)
    await b.engine.runCycle()
    expect(await b.read("small.md")).toBe(note("small\n"))
    expect(await b.read("big.md")).toBeNull()
    await a.write("big.md", note("now it fits\n"))
    await a.engine.runCycle()
    expect(await a.engine.status()).toMatchObject({ kind: "synced" })
    expect(changes).toBe(2)
    await b.engine.runCycle()
    expect(await b.read("big.md")).toBe(note("now it fits\n"))
  },
  SMALL_SET_TIMEOUT,
)

test(
  "a held file that has not changed since it was held is not diffed again each cycle; an edit to it is",
  async () => {
    const bound = 4096
    const server = new FakeSyncServer()
    const a = await makeDevice(server, "a", undefined, { realStore: true, batchBytes: bound })
    devices.push(a)
    const note = (body: string) => `---\ndescription: note\n---\n${body}`
    await a.write("big.md", note(`${"y".repeat(bound * 2)}\n`))
    const captures = spyOn(a.store, "capture")
    const capturesOf = () => captures.mock.calls.filter(([key]) => key === "big.md").length
    for (let cycle = 0; cycle < 3; cycle += 1) expect(await a.engine.runCycle()).toMatchObject({ held: ["big.md"] })
    expect(capturesOf()).toBe(1)
    await a.write("big.md", note(`${"w".repeat(bound * 2)}\n`))
    expect(await a.engine.runCycle()).toMatchObject({ held: ["big.md"] })
    expect(capturesOf()).toBe(2)
    captures.mockRestore()
  },
  SMALL_SET_TIMEOUT,
)

test("an edit whose ops fit the bound but whose framed record does not is held at capture, never journaled (#12306)", async () => {
  const key = "notes/framed-at-the-edge.md"
  const text = `${"z".repeat(2048)}\n`
  // The fake store's ops depend only on the text, so a probe device measures them.
  const probe = await makeDevice(new FakeSyncServer(), "a")
  devices.push(probe)
  const captures = spyOn(probe.store, "capture")
  await probe.write(key, text)
  await probe.engine.runCycle()
  const results = await Promise.all(
    captures.mock.calls.map(([called], i) => (called === key ? captures.mock.results[i]?.value : null)),
  )
  const ops: unknown = results.find((result) => result instanceof Uint8Array)
  captures.mockRestore()
  if (!(ops instanceof Uint8Array)) throw new Error("the probe captured no ops")

  const bound = ops.byteLength + framedRecordBytes(key, 0) - 1
  const server = new FakeSyncServer()
  const logged: string[] = []
  const a = await makeDevice(server, "a", undefined, { batchBytes: bound, log: (line) => logged.push(line) })
  devices.push(a)
  await a.write(key, text)
  expect(await a.engine.runCycle()).toMatchObject({ held: [key] })
  expect(ops.byteLength).toBeLessThan(bound)
  expect((await a.engine.journal.pending()).items).toEqual([])
  expect(logged.filter((line) => /^sync\.item\.(rewound|stuck)/.test(line))).toEqual([])
  expect(await a.engine.status()).toMatchObject({
    kind: "held",
    held: { failure: { kind: "oversized_item", keys: [key], stuck: [] } },
  })
  expect(server.entries).toEqual([])
})

test(
  "a stable hold adds no engine state write: each further idle cycle writes the state once, for its sync time, and the hold still counts its cycles (#12393)",
  async () => {
    const held = await makeDevice(new FakeSyncServer(), "held", undefined, { batchBytes: 1024 })
    devices.push(held)
    await held.write("big.md", `${"q".repeat(4096)}\n`)
    const heldAt = held.clock.now()
    await held.engine.runCycle()
    const writes = spyOn(held.engine.journal, "updateState")
    for (let cycle = 0; cycle < 3; cycle += 1) {
      held.clock.advance(10_000)
      expect(await held.engine.runCycle()).toMatchObject({ held: ["big.md"] })
    }
    const count = writes.mock.calls.length
    writes.mockRestore()
    expect(count).toBe(3)
    expect((await held.engine.state()).lastSyncedAt).toBe(held.clock.now())
    expect(await held.engine.status()).toMatchObject({
      kind: "held",
      at: held.clock.now(),
      held: { since: heldAt, attempts: 4, failure: { kind: "oversized_item", keys: ["big.md"] } },
    })
  },
  SMALL_SET_TIMEOUT,
)

test(
  "a refused entry is never hidden behind a held file: the pause carries the hold, which shows on its own once the refusal clears",
  async () => {
    const server = new FakeSyncServer()
    const a = await makeDevice(server, "a")
    const b = await makeDevice(server, "b", undefined, { batchBytes: 1024 })
    devices.push(a, b)
    await a.write("one.md", "one\n")
    await a.engine.runCycle()
    b.verifier.failing.set(1, "signature")
    await b.write("big.md", `${"q".repeat(4096)}\n`)
    const heldAt = b.clock.now()
    await b.engine.runCycle()
    const pausedHolding = (attempts: number) => ({
      kind: "paused",
      seq: 1,
      code: "signature",
      held: { since: heldAt, attempts, failure: { kind: "oversized_item", keys: ["big.md"] } },
    })
    expect(await b.engine.status()).toMatchObject(pausedHolding(1))
    // Each paused cycle writes its refusal, and the hold counts that cycle too (#13657 review).
    b.clock.advance(10_000)
    await b.engine.runCycle()
    expect(await b.engine.status()).toMatchObject(pausedHolding(2))
    b.verifier.failing.clear()
    b.clock.advance(10_000)
    await b.engine.runCycle()
    expect(await b.engine.status()).toMatchObject({
      kind: "held",
      at: b.clock.now(),
      held: { since: heldAt, attempts: 3, failure: { kind: "oversized_item", keys: ["big.md"] } },
    })
    expect(await b.read("one.md")).toBe("one\n")
  },
  SMALL_SET_TIMEOUT,
)

test(
  "a hold that begins and ends while sync is paused, with no sync time to ride on, is written to the journal then (#12393)",
  async () => {
    const server = new FakeSyncServer()
    const a = await makeDevice(server, "a")
    const b = await makeDevice(server, "b", undefined, { batchBytes: 1024 })
    devices.push(a, b)
    await a.write("one.md", "one\n")
    await a.engine.runCycle()
    b.verifier.failing.set(1, "signature")
    await b.engine.runCycle()
    expect(await b.engine.status()).toEqual({ kind: "paused", seq: 1, code: "signature" })
    await b.write("big.md", `${"q".repeat(4096)}\n`)
    await b.engine.runCycle()
    expect((await b.engine.state()).held).toMatchObject({ keys: ["big.md"], cycles: 1 })
    // The held edit was never journaled, so removing the file leaves nothing to push past the pause.
    await b.write("big.md", null)
    await b.engine.runCycle()
    expect((await b.engine.state()).held).toBeNull()
    expect(await b.engine.status()).toEqual({ kind: "paused", seq: 1, code: "signature" })
  },
  SMALL_SET_TIMEOUT,
)
