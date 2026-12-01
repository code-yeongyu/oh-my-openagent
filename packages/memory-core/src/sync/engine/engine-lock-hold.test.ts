// #16063: a cycle's capture and apply run under the device's memory-write lock, which every memory tool write needs.
// A step that never finishes must not keep that lock: past LOCK_HOLD_MS the engine gives the lock back, fails the
// cycle with a typed timeout naming the stalled stage, shows the stall in its status, refuses to start another cycle
// beside the abandoned step, and retries on its own once that step ends. Driven by the engine's clock, no real waits.

import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { acquireLock, releaseLock, withLock } from "../../locks/acquire"
import { memoryWriterLockPath } from "../../locks/domains"
import { createLockRecord } from "../../locks/lock-record"
import { SyncEngine } from "./engine"
import { ACCOUNT, type Device, GIT_TEST_TIMEOUT, gitRepo, makeDevice, ManualClock } from "./engine-harness.test-support"
import { FAKE_SPACE, FakeSealer, FakeVerifier } from "./fake-crypto.test-support"
import { FakeSyncServer } from "./fake-server.test-support"
import { FakeItemStore } from "./fake-store.test-support"
import { LOCK_HOLD_MS, SyncLockHoldTimeoutError } from "./lock-hold"

const dirs: string[] = []
const engines: SyncEngine[] = []
const devices: Device[] = []
const gates: Gate[] = []
afterEach(async () => {
  for (const gate of gates.splice(0)) gate.release.resolve()
  for (const engine of engines.splice(0)) await engine.stop()
  for (const device of devices.splice(0)) await device.dispose()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** A store step that, while active, waits until the test releases it: a step that never finishes on its own. */
interface Gate {
  active: boolean
  readonly entered: PromiseWithResolvers<void>
  readonly release: PromiseWithResolvers<void>
}

const gate = (): Gate => {
  const made = { active: true, entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }
  gates.push(made)
  return made
}

const pass = async (step: Gate): Promise<void> => {
  if (!step.active) return
  step.entered.resolve()
  await step.release.promise
}

interface Rig {
  readonly engine: SyncEngine
  readonly clock: ManualClock
  readonly root: string
  readonly lockPath: string
  readonly warnings: string[]
}

/** One device over the real memory-write lock file, with its store's capture or apply held by `stall`. */
async function rig(server: FakeSyncServer, name: string, stall: { capture?: Gate; apply?: Gate }): Promise<Rig> {
  const base = await mkdtemp(join(tmpdir(), `omo-sync-hold-${name}-`))
  dirs.push(base)
  const root = join(base, "memory")
  const state = join(base, "device")
  const locks = join(base, "locks")
  await Promise.all([root, state, locks].map((dir) => mkdir(dir, { recursive: true })))
  const lockPath = memoryWriterLockPath(locks)
  const store = new FakeItemStore(state, name)
  const capture = store.capture.bind(store)
  const apply = store.apply.bind(store)
  store.capture = async (key, text) => {
    if (stall.capture !== undefined) await pass(stall.capture)
    return capture(key, text)
  }
  store.apply = async (key, ops) => {
    if (stall.apply !== undefined) await pass(stall.apply)
    return apply(key, ops)
  }
  const clock = new ManualClock()
  const warnings: string[] = []
  const engine = new SyncEngine({
    repo: await gitRepo(root),
    store,
    transport: server.transport(`device:${name}`),
    verifier: new FakeVerifier(ACCOUNT),
    sealer: new FakeSealer(ACCOUNT),
    space: FAKE_SPACE,
    account: ACCOUNT,
    // The production writer (open.ts): the shared memory-write lock file, taken without a wait here.
    lock: {
      withLock: async (fn) => withLock(lockPath, await createLockRecord("memory sync apply"), fn, { waitTimeoutMs: 0 }),
    },
    clock,
    random: () => 0,
    log: (line, level) => {
      if (level === "warn") warnings.push(line)
    },
  })
  engines.push(engine)
  return { engine, clock, root, lockPath, warnings }
}

/** A memory tool's write takes the lock at once: it throws LockContentionError while anything else holds it. */
async function memoryWriteTakesLock(lockPath: string): Promise<void> {
  const writer = await createLockRecord("memory tool write")
  await acquireLock(lockPath, writer, { waitTimeoutMs: 0 })
  await releaseLock(lockPath, writer)
}

const stalledCycle = async (cycle: Promise<unknown>): Promise<SyncLockHoldTimeoutError> => {
  const error = await cycle.then(
    () => null,
    (failure: unknown) => failure,
  )
  if (!(error instanceof SyncLockHoldTimeoutError)) throw new Error(`the cycle did not time out its hold: ${error}`)
  return error
}

test(
  "#given a capture that never finishes under the memory-write lock #when the hold bound passes #then the lock is given back, the stall is shown, and the engine retries once the step ends",
  async () => {
    const server = new FakeSyncServer()
    const capture = gate()
    const device = await rig(server, "stuck", { capture })
    await writeFile(join(device.root, "note.md"), "written before the stall\n")
    const heldSince = device.clock.now()
    const cycle = device.engine.runCycle()
    await capture.entered.promise

    device.clock.advance(LOCK_HOLD_MS)
    const error = await stalledCycle(cycle)

    expect({ code: error.code, stage: error.stage, heldMs: error.heldMs }).toEqual({
      code: "memory_write_lock_hold_timeout",
      stage: "capture",
      heldMs: LOCK_HOLD_MS,
    })
    await memoryWriteTakesLock(device.lockPath)
    expect(await device.engine.status()).toMatchObject({
      kind: "failing",
      failure: {
        kind: "apply_stalled",
        stage: "capture",
        heldSince,
        cause: { code: "memory_write_lock_hold_timeout" },
      },
    })
    expect(await stalledCycle(device.engine.runCycle())).toBe(error)
    await memoryWriteTakesLock(device.lockPath)
    expect(device.warnings).toHaveLength(1)

    capture.active = false
    const retried = device.engine.nextCycle()
    capture.release.resolve()
    expect(await retried).toMatchObject({ pushed: true })
    expect(server.appends.map((append) => append.ok)).toEqual([true])
    expect((await device.engine.status()).kind).toBe("synced")
  },
  GIT_TEST_TIMEOUT,
)

test(
  "#given an apply of a received batch that never finishes #when the hold bound passes #then the timeout names the apply stage and the waiting items, and the lock is free",
  async () => {
    const server = new FakeSyncServer()
    const origin = await makeDevice(server, "origin")
    devices.push(origin)
    await origin.write("shared.md", "from the other device\n")
    expect(await origin.engine.runCycle()).toMatchObject({ pushed: true })
    const apply = gate()
    const device = await rig(server, "receiver", { apply })
    const cycle = device.engine.runCycle()
    await apply.entered.promise

    device.clock.advance(LOCK_HOLD_MS)
    const error = await stalledCycle(cycle)

    expect({ stage: error.stage, items: error.items }).toEqual({ stage: "apply", items: 1 })
    await memoryWriteTakesLock(device.lockPath)
    expect(await device.engine.status()).toMatchObject({
      kind: "failing",
      failure: { kind: "apply_stalled", stage: "apply" },
    })
  },
  GIT_TEST_TIMEOUT,
)
