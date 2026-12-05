// #15423: a device whose recovery left a write hold must not write to the account: no batch is sealed, reserved,
// uploaded or appended, and the freeze settler (which can rotate the keyring) is not asked. The engine reads the hold
// once per cycle, so the first cycle after recovery releases it pushes the queued edit.

import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { SyncEngine } from "./engine"
import { ACCOUNT, gitRepo, inProcessLock, ManualClock } from "./engine-harness.test-support"
import { FAKE_SPACE, FakeSealer, FakeVerifier } from "./fake-crypto.test-support"
import { FakeSyncServer } from "./fake-server.test-support"
import { FakeItemStore } from "./fake-store.test-support"

const dirs: string[] = []
const engines: SyncEngine[] = []
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

test("#given a held device with a queued edit #when cycles run #then nothing is sealed or appended and no freeze is settled until the hold is released", async () => {
  const base = await mkdtemp(join(tmpdir(), "omo-sync-write-hold-"))
  dirs.push(base)
  const root = join(base, "memory")
  const state = join(base, "device")
  await mkdir(root, { recursive: true })
  await mkdir(state, { recursive: true })
  const server = new FakeSyncServer()
  const sealer = new FakeSealer(ACCOUNT)
  let sealed = 0
  let settled = 0
  let held = true
  const engine = new SyncEngine({
    repo: await gitRepo(root),
    store: new FakeItemStore(state, "held"),
    transport: server.transport("device:held"),
    verifier: new FakeVerifier(ACCOUNT),
    sealer: {
      limitBytes: sealer.limitBytes,
      recordBytes: sealer.recordBytes,
      seal: (...args) => {
        sealed += 1
        return sealer.seal(...args)
      },
    },
    space: FAKE_SPACE,
    account: ACCOUNT,
    lock: inProcessLock(),
    clock: new ManualClock(),
    random: () => 0,
    freeze: {
      settle: async () => {
        settled += 1
        return { kind: "clear" }
      },
    },
    writeHeld: async () => held,
  })
  engines.push(engine)
  await writeFile(join(root, "note.md"), "written while held\n")
  const whileHeld = await engine.runCycle()
  expect([whileHeld.pushed, sealed, settled, server.appends.length]).toEqual([false, 0, 0, 0])
  held = false
  expect((await engine.runCycle()).pushed).toBe(true)
  expect(server.appends.map((append) => append.ok)).toEqual([true])
})
