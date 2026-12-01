// #16063: a cycle's capture and apply run under the device's memory-write lock, which every memory tool write needs.
// A step that stops making progress (or runs past the ceiling) is aborted; the lock stays held while a call already
// in flight settles, and goes back once the step settles or the release grace passes. The engine shows the stall,
// runs no cycle beside the aborted step and retries once it ends. Driven by the engine's clock, no real waits.

import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { acquireLock, LockContentionError, releaseLock, withLock } from "../../locks/acquire"
import { memoryWriterLockPath } from "../../locks/domains"
import { createLockRecord } from "../../locks/lock-record"
import { type CycleReport, SyncEngine } from "./engine"
import { ACCOUNT, type Device, gitRepo, makeDevice, ManualClock } from "./engine-harness.test-support"
import { FAKE_SPACE, FakeSealer, FakeVerifier } from "./fake-crypto.test-support"
import { FakeSyncServer } from "./fake-server.test-support"
import { FakeItemStore } from "./fake-store.test-support"
import { LOCK_HOLD_MAX_MS, LOCK_IDLE_MS, RELEASE_GRACE_MS, SyncLockHoldTimeoutError } from "./lock-hold"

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

interface Gate {
  active: boolean
  readonly entered: PromiseWithResolvers<void>
  readonly release: PromiseWithResolvers<void>
  /** A file the gated call writes once released, before it returns: a write already in flight at the stall. */
  readonly lands?: string
}

const gate = (lands?: string): Gate => {
  const made = {
    active: true,
    entered: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    ...(lands === undefined ? {} : { lands }),
  }
  gates.push(made)
  return made
}

const pass = async (step: Gate): Promise<void> => {
  if (!step.active) return
  step.active = false
  step.entered.resolve()
  await step.release.promise
  if (step.lands !== undefined) await writeFile(step.lands, "landed\n")
}

interface Stall {
  readonly capture?: Gate
  readonly apply?: Gate
  /** This many store applies each take one minute of engine clock (progress, slowly). */
  readonly slowApplies?: number
}

interface Rig {
  readonly engine: SyncEngine
  readonly clock: ManualClock
  readonly root: string
  readonly lockPath: string
  readonly warnings: string[]
  readonly calls: { capture: number }
  /** The directories, for a fresh engine over the same device (a restart). */
  readonly base: string
}

/** One device over the real memory-write lock file, with its store's capture or apply held as `stall` says. */
async function rig(server: FakeSyncServer, name: string, stall: Stall, restartOf?: Rig): Promise<Rig> {
  const base = restartOf?.base ?? (await mkdtemp(join(tmpdir(), `omo-sync-hold-${name}-`)))
  if (restartOf === undefined) dirs.push(base)
  const root = join(base, "memory")
  const state = join(base, "device")
  const locks = join(base, "locks")
  await Promise.all([root, state, locks].map((dir) => mkdir(dir, { recursive: true })))
  const lockPath = memoryWriterLockPath(locks)
  const clock = new ManualClock()
  const store = new FakeItemStore(state, name)
  const capture = store.capture.bind(store)
  const apply = store.apply.bind(store)
  const calls = { capture: 0 }
  let slow = stall.slowApplies ?? 0
  store.capture = async (key, text) => {
    calls.capture += 1
    if (stall.capture !== undefined) await pass(stall.capture)
    return capture(key, text)
  }
  store.apply = async (key, ops) => {
    if (stall.apply !== undefined) await pass(stall.apply)
    if (slow > 0) {
      slow -= 1
      await new Promise<void>((resolve) => clock.after(60_000, resolve))
    }
    return apply(key, ops)
  }
  const warnings: string[] = []
  const engine = new SyncEngine({
    repo: await gitRepo(root, restartOf !== undefined),
    store,
    transport: server.transport(`device:${name}`),
    verifier: new FakeVerifier(ACCOUNT),
    sealer: new FakeSealer(ACCOUNT),
    space: FAKE_SPACE,
    account: ACCOUNT,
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
  return { engine, clock, root, lockPath, warnings, calls, base }
}

/** A memory tool's write takes the lock at once: it throws LockContentionError while anything else holds it. */
async function memoryWriteTakesLock(lockPath: string): Promise<void> {
  const writer = await createLockRecord("memory tool write")
  await acquireLock(lockPath, writer, { waitTimeoutMs: 0 })
  await releaseLock(lockPath, writer)
}

const failure = (cycle: Promise<unknown>): Promise<unknown> =>
  cycle.then(
    () => null,
    (error: unknown) => error,
  )

async function stalledCycle(cycle: Promise<unknown>): Promise<SyncLockHoldTimeoutError> {
  const error = await failure(cycle)
  if (!(error instanceof SyncLockHoldTimeoutError)) throw new Error(`the cycle did not stall: ${String(error)}`)
  return error
}

/** Moves the engine clock a minute at a time while the cycle waits on it, until the cycle settles. */
async function pump(device: Rig, cycle: Promise<CycleReport>): Promise<unknown> {
  let settled = false
  const outcome = cycle
    .then(
      (report) => report,
      (error: unknown) => error,
    )
    .finally(() => (settled = true))
  while (!settled) {
    await Promise.race([outcome, device.clock.untilPending()])
    if (!settled) device.clock.advance(60_000)
  }
  return outcome
}

/** What a process exit leaves: the lock record naming a pid the kernel no longer knows. */
async function holderDies(lockPath: string): Promise<void> {
  const child = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" })
  expect(await child.exited).toBe(0)
  const record: unknown = JSON.parse(await readFile(lockPath, "utf8"))
  await writeFile(lockPath, JSON.stringify({ ...(record as object), pid: child.pid }))
}

async function receiving(server: FakeSyncServer, count: number, stall: Stall): Promise<Rig> {
  const origin = await makeDevice(server, "origin")
  devices.push(origin)
  for (let i = 0; i < count; i++) await origin.write(`shared-${i}.md`, `from the other device ${i}\n`)
  expect(await origin.engine.runCycle()).toMatchObject({ pushed: true })
  return rig(server, "receiver", stall)
}

test("#given a capture that never finishes under the memory-write lock #when it makes no progress past the idle bound #then the lock stays held past the release grace, the stall is shown, no cycle runs, and the lock goes back only when the step ends", async () => {
  const server = new FakeSyncServer()
  const capture = gate()
  const device = await rig(server, "stuck", { capture })
  await writeFile(join(device.root, "note.md"), "written before the stall\n")
  const heldSince = device.clock.now()
  const cycle = device.engine.runCycle()
  await capture.entered.promise

  device.clock.advance(LOCK_IDLE_MS)
  expect(await failure(memoryWriteTakesLock(device.lockPath))).toBeInstanceOf(LockContentionError)
  device.clock.advance(RELEASE_GRACE_MS)
  const error = await stalledCycle(cycle)

  expect([error.code, error.stage, error.bound, error.heldMs, error.unsettled]).toEqual([
    "memory_write_lock_hold_timeout",
    "capture",
    "idle",
    LOCK_IDLE_MS,
    true,
  ])
  expect(await failure(memoryWriteTakesLock(device.lockPath))).toBeInstanceOf(LockContentionError)
  expect(await device.engine.status()).toMatchObject({
    kind: "failing",
    failure: {
      kind: "apply_stalled",
      stage: "capture",
      heldSince,
      unsettled: true,
      cause: { code: "memory_write_lock_hold_timeout" },
    },
  })
  expect(await stalledCycle(device.engine.runCycle())).toBe(error)
  device.clock.advance(LOCK_HOLD_MAX_MS)
  expect(await failure(memoryWriteTakesLock(device.lockPath))).toBeInstanceOf(LockContentionError)
  expect(device.warnings).toHaveLength(1)

  const retried = device.engine.nextCycle()
  capture.release.resolve()
  expect(await retried).toMatchObject({ pushed: true })
  expect(server.appends.map((append) => append.ok)).toEqual([true])
  expect((await device.engine.status()).kind).toBe("synced")
})

test("#given a store call in flight when the capture stalls #when it finishes within the release grace #then its write lands while the lock is still held, no later store call runs, and only then is the lock free", async () => {
  const server = new FakeSyncServer()
  const base = await mkdtemp(join(tmpdir(), "omo-sync-hold-late-"))
  dirs.push(base)
  const marker = join(base, "late-write")
  const capture = gate(marker)
  const device = await rig(server, "inflight", { capture })
  await writeFile(join(device.root, "a.md"), "a\n")
  await writeFile(join(device.root, "b.md"), "b\n")
  const cycle = device.engine.runCycle()
  await capture.entered.promise

  device.clock.advance(LOCK_IDLE_MS)
  const callsAtStall = device.calls.capture
  expect(await failure(memoryWriteTakesLock(device.lockPath))).toBeInstanceOf(LockContentionError)
  capture.release.resolve()
  const error = await stalledCycle(cycle)

  expect([error.stage, error.unsettled]).toEqual(["capture", false])
  expect(await readFile(marker, "utf8")).toBe("landed\n")
  expect(device.calls.capture).toBe(callsAtStall)
  // The settled step lets the engine retry at once: the retry takes the lock the aborted step gave back.
  expect(await device.engine.nextCycle()).toMatchObject({ pushed: true })
  await memoryWriteTakesLock(device.lockPath)
})

test("#given an apply of a received batch that never finishes #when the bounds pass #then the timeout names the apply stage and the waiting items, and the lock goes back once the apply ends", async () => {
  const server = new FakeSyncServer()
  const apply = gate()
  const device = await receiving(server, 1, { apply })
  const cycle = device.engine.runCycle()
  await apply.entered.promise

  device.clock.advance(LOCK_IDLE_MS)
  device.clock.advance(RELEASE_GRACE_MS)
  const error = await stalledCycle(cycle)

  expect({ stage: error.stage, items: error.items }).toEqual({ stage: "apply", items: 1 })
  expect(await device.engine.status()).toMatchObject({
    kind: "failing",
    failure: { kind: "apply_stalled", stage: "apply", unsettled: true },
  })
  const retried = device.engine.nextCycle()
  apply.release.resolve()
  expect(await retried).toMatchObject({ applied: 1 })
  await memoryWriteTakesLock(device.lockPath)
})

test("#given an apply that takes a minute per item #when seven items take longer than five minutes in all #then it keeps progressing under the idle bound and the cycle completes", async () => {
  const server = new FakeSyncServer()
  const device = await receiving(server, 7, { slowApplies: 7 })
  const started = device.clock.now()

  expect(await pump(device, device.engine.runCycle())).toMatchObject({ applied: 1 })

  expect(device.clock.now() - started).toBeGreaterThanOrEqual(7 * 60_000)
  await memoryWriteTakesLock(device.lockPath)
})

test("#given an apply that keeps progressing #when it is still running at the hold ceiling #then it stalls on the ceiling", async () => {
  const server = new FakeSyncServer()
  const items = LOCK_HOLD_MAX_MS / 60_000 + 1
  const device = await receiving(server, items, { slowApplies: items })

  const error = await pump(device, device.engine.runCycle())

  expect(error).toBeInstanceOf(SyncLockHoldTimeoutError)
  expect(error).toMatchObject({ stage: "apply", bound: "ceiling", heldMs: LOCK_HOLD_MAX_MS })
  expect(await pump(device, device.engine.nextCycle())).toMatchObject({ applied: 1 })
  await memoryWriteTakesLock(device.lockPath)
})

test("#given a stopped step that never settles #when the process holding it exits and OmO restarts #then the next writer reclaims the lock and a fresh engine syncs", async () => {
  const server = new FakeSyncServer()
  const capture = gate()
  const device = await rig(server, "restarted", { capture })
  await writeFile(join(device.root, "note.md"), "written before the stall\n")
  const cycle = device.engine.runCycle()
  await capture.entered.promise
  device.clock.advance(LOCK_IDLE_MS)
  device.clock.advance(RELEASE_GRACE_MS)
  expect((await stalledCycle(cycle)).unsettled).toBe(true)
  expect(await failure(memoryWriteTakesLock(device.lockPath))).toBeInstanceOf(LockContentionError)

  await holderDies(device.lockPath)
  const restarted = await rig(server, "restarted", {}, device)

  expect(await restarted.engine.runCycle()).toMatchObject({ pushed: true })
  await memoryWriteTakesLock(device.lockPath)
})
