// A held item is logged once per state change, not once per cycle (#12547): the same hold on the next cycle says
// nothing new, a changed hold says it again, and a hold that ends and comes back is a new hold.

import { writeFile } from "node:fs/promises"
import { join } from "node:path"

import { afterEach, expect, test } from "bun:test"

import { type Device, makeDevice } from "./engine-harness.test-support"
import { FakeSyncServer } from "./fake-server.test-support"
import { toBase64 } from "./journal"

const TIMEOUT = 60_000
const BOUND = 4096
const KEY = "notes/big.md"

const devices: Device[] = []
afterEach(async () => {
  for (const d of devices.splice(0)) await d.dispose()
}, TIMEOUT)

const rejected = (lines: readonly string[]) =>
  lines.filter((line) => line === `sync.item.rejected side=capture len=${Buffer.byteLength(KEY)} rule=oversized`)

test(
  "an oversized file held across cycles is logged when the hold starts, when its content changes, and when it comes back",
  async () => {
    const lines: string[] = []
    const a = await makeDevice(new FakeSyncServer(), "a", undefined, {
      batchBytes: BOUND,
      log: (line) => lines.push(line),
    })
    devices.push(a)
    await a.write(KEY, `${"x".repeat(BOUND * 2)}\n`)
    expect(await a.engine.runCycle()).toMatchObject({ held: [KEY] })
    expect(await a.engine.runCycle()).toMatchObject({ held: [KEY] })
    expect(rejected(lines)).toHaveLength(1)

    await a.write(KEY, `${"y".repeat(BOUND * 2)}\n`)
    expect(await a.engine.runCycle()).toMatchObject({ held: [KEY] })
    expect(await a.engine.runCycle()).toMatchObject({ held: [KEY] })
    expect(rejected(lines)).toHaveLength(2)

    await a.write(KEY, "small now\n")
    expect(await a.engine.runCycle()).toMatchObject({ held: [] })
    await a.write(KEY, `${"z".repeat(BOUND * 2)}\n`)
    expect(await a.engine.runCycle()).toMatchObject({ held: [KEY] })
    expect(rejected(lines)).toHaveLength(3)
  },
  TIMEOUT,
)

test(
  "a queued op no batch can carry is logged as held on push once, not on every cycle it stays queued",
  async () => {
    const lines: string[] = []
    const a = await makeDevice(new FakeSyncServer(), "a", undefined, {
      realStore: true,
      batchBytes: BOUND,
      log: (line) => lines.push(line),
    })
    devices.push(a)
    await a.engine.runCycle()
    const foreign = { key: "foreign.md", ops: toBase64(new Uint8Array(BOUND * 2).fill(7)) }
    await writeFile(
      join(a.repo.gitDir, "omo-sync", "pending.json"),
      `${JSON.stringify({ items: [foreign], outgoing: null })}\n`,
    )
    for (let cycle = 0; cycle < 3; cycle++)
      expect(await a.engine.runCycle()).toMatchObject({ held: ["foreign.md"] })
    expect(lines.filter((line) => line.startsWith("sync.item.held side=push"))).toEqual([
      `sync.item.held side=push len=${Buffer.byteLength("foreign.md")}`,
    ])
  },
  TIMEOUT,
)
