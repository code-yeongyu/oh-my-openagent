// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  handleDoriDaemonRoute,
  resolveDoriRoot,
  startDoriTimers,
  type DoriDaemonDutyResult,
  type DoriDaemonFreshnessResult,
  type DoriDaemonHourlyResult,
  type DoriDaemonTickDeps,
  type DoriDaemonWatchers,
  type DoriSetIntervalFn,
  type DoriTimerErrorInfo,
  type DoriTimersHandle,
} from "../src/daemon/dori-timers.ts"
import { saveRegistry } from "../src/daemon/registry.ts"
import { DoriSdkError } from "../src/kernel/dori-helpers.ts"
import { listInbox } from "../src/features/dori-lane-store.ts"

const NOW = 1_700_000_000_000
const ENROLLED_AT = "2026-01-01T00:00:00.000Z"

interface FakeTimer {
  id: number
  callback: () => void
  ms: number
  cleared: boolean
}

interface FakeScheduler {
  timers: FakeTimer[]
  setIntervalFn: DoriSetIntervalFn
  clearIntervalFn: (handle: unknown) => void
  fire(index: number): void
}

function createFakeScheduler(): FakeScheduler {
  const timers: FakeTimer[] = []
  let nextId = 0
  return {
    timers,
    setIntervalFn: (callback, ms) => {
      nextId += 1
      const timer: FakeTimer = { id: nextId, callback, ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearIntervalFn: (handle) => {
      if (typeof handle === "object" && handle !== null && "cleared" in handle) {
        handle.cleared = true
      }
    },
    fire(index) {
      const timer = timers[index]
      if (timer === undefined) throw new Error(`no fake timer at index ${index}`)
      timer.callback()
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

function dutyResult(deps: DoriDaemonTickDeps): DoriDaemonDutyResult {
  return {
    stopped: false,
    skipped: false,
    at: deps.now,
    actions: [],
    flushed: [],
    nudged: [],
    escalated: [],
    stuck: [],
    lost: [],
  }
}

function hourlyResult(deps: DoriDaemonTickDeps): DoriDaemonHourlyResult {
  return {
    skipped: false,
    startedAt: deps.now,
    finishedAt: deps.now,
    stages: [],
    counts: {},
    pruned: 0,
    askDue: false,
    askDueItems: [],
  }
}

function freshnessResult(deps: DoriDaemonTickDeps): DoriDaemonFreshnessResult {
  return { stale: [], details: [], probesAvailable: false, at: deps.now }
}

interface FakeWatchersOptions {
  duty?: (deps: DoriDaemonTickDeps) => Promise<DoriDaemonDutyResult>
  hourly?: (deps: DoriDaemonTickDeps) => Promise<DoriDaemonHourlyResult>
  freshness?: (deps: DoriDaemonTickDeps) => Promise<DoriDaemonFreshnessResult>
}

interface FakeWatchers {
  watchers: DoriDaemonWatchers
  dutyDeps: DoriDaemonTickDeps[]
  hourlyDeps: DoriDaemonTickDeps[]
  freshnessDeps: DoriDaemonTickDeps[]
}

function fakeWatchers(options: FakeWatchersOptions = {}): FakeWatchers {
  const dutyDeps: DoriDaemonTickDeps[] = []
  const hourlyDeps: DoriDaemonTickDeps[] = []
  const freshnessDeps: DoriDaemonTickDeps[] = []
  const watchers: DoriDaemonWatchers = {
    dutyTick: async (deps) => {
      dutyDeps.push(deps)
      return options.duty !== undefined ? options.duty(deps) : dutyResult(deps)
    },
    hourlyTick: async (deps) => {
      hourlyDeps.push(deps)
      return options.hourly !== undefined ? options.hourly(deps) : hourlyResult(deps)
    },
    freshnessSweep: async (deps) => {
      freshnessDeps.push(deps)
      return options.freshness !== undefined ? options.freshness(deps) : freshnessResult(deps)
    },
  }
  return { watchers, dutyDeps, hourlyDeps, freshnessDeps }
}

describe("dori daemon timers", () => {
  let agentDir = ""
  let handles: DoriTimersHandle[] = []

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-dori-daemon-timers-"))
    handles = []
  })

  afterEach(() => {
    for (const handle of handles) handle.stop()
    handles = []
    rmSync(agentDir, { recursive: true, force: true })
  })

  function startFake(options: FakeWatchersOptions = {}, extra: { freshnessIntervalMs?: number | null; onError?: (error: unknown, info: DoriTimerErrorInfo) => void } = {}) {
    const scheduler = createFakeScheduler()
    const fake = fakeWatchers(options)
    const handle = startDoriTimers({
      agentDir,
      watchers: fake.watchers,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
      now: () => NOW,
      ...(extra.freshnessIntervalMs !== undefined ? { freshnessIntervalMs: extra.freshnessIntervalMs } : {}),
      ...(extra.onError !== undefined ? { onError: extra.onError } : {}),
    })
    handles.push(handle)
    return { handle, scheduler, fake }
  }

  test("#given a fresh agentDir #when timers start #then daemon lock acquired, status shape, default intervals scheduled", () => {
    // given / when
    const { handle, scheduler } = startFake()

    // then canonical derivation: dataDir is <agentDir>/opencode-port, dori root below it
    const expectedDataDir = join(agentDir, "opencode-port")
    const expectedDoriRoot = join(expectedDataDir, "dori")
    const expectedLockPath = join(expectedDoriRoot, "loop.lock")
    expect(handle.doriRoot).toBe(expectedDoriRoot)
    expect(handle.dataDir).toBe(expectedDataDir)
    expect(handle.lockPath).toBe(expectedLockPath)
    expect(existsSync(expectedLockPath)).toBe(true)
    const holder = JSON.parse(readFileSync(expectedLockPath, "utf8")) as Record<string, unknown>
    expect(holder["pid"]).toBe(process.pid)
    expect(holder["acquiredAt"]).toBe(NOW)

    // then status shape
    expect(handle.status()).toMatchObject({
      running: true,
      pid: process.pid,
      startedAt: NOW,
      lockPath: expectedLockPath,
      ticks: { duty: 0, hourly: 0 },
    })

    // then default intervals: duty 60s, hourly 3600s, freshness off
    expect(scheduler.timers.map((timer) => timer.ms)).toEqual([60_000, 3_600_000])
  })

  test("#given agentDir, dataDir, and doriRoot variants #when resolveDoriRoot runs #then precedence doriRoot over dataDir over agentDir", () => {
    // given / when / then
    expect(resolveDoriRoot({ agentDir })).toEqual({
      doriRoot: join(agentDir, "opencode-port", "dori"),
      dataDir: join(agentDir, "opencode-port"),
      agentDir,
    })
    const dataDir = join(agentDir, "custom-data")
    expect(resolveDoriRoot({ dataDir })).toEqual({
      doriRoot: join(dataDir, "dori"),
      dataDir,
      agentDir,
    })
    const doriRoot = join(agentDir, "custom-dori")
    expect(resolveDoriRoot({ agentDir, dataDir, doriRoot })).toEqual({
      doriRoot,
      dataDir,
      agentDir,
    })
    expect(() => resolveDoriRoot({})).toThrow("dori timers require agentDir, dataDir, or doriRoot")
  })

  test("#given a running timers instance #when a second starter targets the same root #then busy DoriSdkError naming the holder", () => {
    // given
    startFake()

    // when
    let caught: unknown
    try {
      const secondScheduler = createFakeScheduler()
      startDoriTimers({
        agentDir,
        watchers: fakeWatchers().watchers,
        setIntervalFn: secondScheduler.setIntervalFn,
        clearIntervalFn: secondScheduler.clearIntervalFn,
        now: () => NOW,
      })
    } catch (error) {
      caught = error
    }

    // then
    if (!(caught instanceof DoriSdkError)) throw new Error("expected a DoriSdkError")
    expect(caught.kind).toBe("busy")
    expect(caught.message).toContain("loop.lock")
    expect(caught.message).toContain(String(process.pid))
  })

  test("#given running timers #when tickNow runs #then duty and hourly watchers each run once with canonical deps", async () => {
    // given
    const { handle, fake } = startFake()

    // when
    const result = await handle.tickNow()

    // then
    const expectedDataDir = join(agentDir, "opencode-port")
    expect(fake.dutyDeps).toEqual([{ dataDir: expectedDataDir, now: NOW }])
    expect(fake.hourlyDeps).toEqual([{ dataDir: expectedDataDir, now: NOW }])
    expect(result.duty?.at).toBe(NOW)
    expect(result.hourly?.startedAt).toBe(NOW)
    expect(handle.status().ticks).toMatchObject({ duty: 1, hourly: 1 })
  })

  test("#given running timers #when interval callbacks fire #then duty and hourly ticks run on their own intervals", async () => {
    // given
    const { handle, scheduler, fake } = startFake()

    // when
    scheduler.fire(0)
    await flushMicrotasks()

    // then
    expect(fake.dutyDeps).toHaveLength(1)
    expect(fake.hourlyDeps).toHaveLength(0)

    // when
    scheduler.fire(1)
    await flushMicrotasks()

    // then
    expect(fake.hourlyDeps).toHaveLength(1)
    expect(handle.status().ticks).toMatchObject({ duty: 1, hourly: 1 })
  })

  test("#given the duty stop file exists #when the duty interval fires #then watcher dutyTick is not called and skippedStopped counts, hourly still runs", async () => {
    // given
    const { handle, scheduler, fake } = startFake()
    const doriRoot = handle.doriRoot
    mkdirSync(join(doriRoot, "duty"), { recursive: true })
    writeFileSync(join(doriRoot, "duty", "stop.json"), `${JSON.stringify({ reason: "test stop", at: NOW })}\n`, "utf8")

    // when
    scheduler.fire(0)
    await flushMicrotasks()

    // then duty is gated by the daemon double-check before the watcher runs
    expect(fake.dutyDeps).toHaveLength(0)
    expect(handle.status().ticks.skippedStopped).toBe(1)
    expect(handle.status().ticks.duty).toBe(0)
    expect(handle.status().dutyStopPresent).toBe(true)

    // when hourly fires
    scheduler.fire(1)
    await flushMicrotasks()

    // then hourly is not gated by the duty kill switch
    expect(fake.hourlyDeps).toHaveLength(1)
  })

  test("#given a duty watcher that throws once #when its interval fires twice #then onError records the failure and the next fire succeeds", async () => {
    // given
    let attempts = 0
    const errors: Array<{ error: unknown; info: DoriTimerErrorInfo }> = []
    const { handle, scheduler, fake } = startFake(
      {
        duty: (deps) => {
          attempts += 1
          if (attempts === 1) return Promise.reject(new Error("duty exploded"))
          return Promise.resolve(dutyResult(deps))
        },
      },
      { onError: (error, info) => errors.push({ error, info }) },
    )

    // when the failing fire runs
    scheduler.fire(0)
    await flushMicrotasks()

    // then the error is recorded, not fatal
    expect(fake.dutyDeps).toHaveLength(1)
    expect(errors).toHaveLength(1)
    expect(errors[0]?.info).toEqual({ tick: "duty", at: NOW })
    expect(errors[0]?.error).toBeInstanceOf(Error)
    expect((errors[0]?.error as Error).message).toBe("duty exploded")
    expect(handle.status().ticks.lastError).toContain("duty exploded")
    expect(handle.status().ticks.lastErrorAt).toBe(NOW)
    expect(handle.status().ticks.duty).toBe(0)
    expect(handle.status().running).toBe(true)

    // when the next fire runs
    scheduler.fire(0)
    await flushMicrotasks()

    // then the loop continued and the tick succeeded
    expect(fake.dutyDeps).toHaveLength(2)
    expect(handle.status().ticks.duty).toBe(1)
  })

  test("#given a duty tick still in flight #when its interval fires again #then the overlap is skipped and counted, then the next fire runs", async () => {
    // given
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    const { handle, scheduler, fake } = startFake({
      duty: (deps) => {
        calls += 1
        if (calls === 1) return gate.then(() => dutyResult(deps))
        return Promise.resolve(dutyResult(deps))
      },
    })

    // when the first fire starts a pending tick and the interval fires again
    scheduler.fire(0)
    scheduler.fire(0)
    await flushMicrotasks()

    // then no overlap ran
    expect(fake.dutyDeps).toHaveLength(1)
    expect(handle.status().ticks.skippedOverlap).toBe(1)
    expect(handle.status().ticks.duty).toBe(0)

    // when the pending tick settles and the interval fires once more
    if (release === undefined) throw new Error("expected the deferred duty tick to be pending")
    release()
    await flushMicrotasks()
    scheduler.fire(0)
    await flushMicrotasks()

    // then ticks ran twice in total with one counted overlap skip
    expect(fake.dutyDeps).toHaveLength(2)
    expect(handle.status().ticks.duty).toBe(2)
    expect(handle.status().ticks.skippedOverlap).toBe(1)
  })

  test("#given running timers #when stop runs and a captured interval callback fires #then nothing runs and intervals are cleared", async () => {
    // given
    const { handle, scheduler, fake } = startFake()
    const captured = scheduler.timers[0]?.callback
    if (captured === undefined) throw new Error("expected a captured duty interval callback")

    // when
    handle.stop()
    captured()
    await flushMicrotasks()

    // then
    expect(handle.status().running).toBe(false)
    expect(fake.dutyDeps).toHaveLength(0)
    expect(scheduler.timers.every((timer) => timer.cleared)).toBe(true)

    // when tickNow runs after stop
    const result = await handle.tickNow()

    // then it is a no-op result
    expect(result).toEqual({})
    expect(fake.dutyDeps).toHaveLength(0)
    expect(fake.hourlyDeps).toHaveLength(0)
  })

  test("#given stopped timers #when a new starter targets the same root #then the lock was released and re-acquired", () => {
    // given
    const { handle } = startFake()
    const lockPath = handle.lockPath
    expect(existsSync(lockPath)).toBe(true)

    // when
    handle.stop()

    // then the process lock file is gone
    expect(existsSync(lockPath)).toBe(false)

    // when a fresh starter runs
    const restarted = startFake()

    // then it owns the lock again
    expect(restarted.handle.status().running).toBe(true)
    expect(existsSync(lockPath)).toBe(true)
  })

  test("#given freshness sweep configured #when its interval and tickNow run #then freshness runs only on its configured cadence", async () => {
    // given default-off handles first, in a separate starter on another root shape
    const { handle: offHandle, scheduler: offScheduler, fake: offFake } = startFake({}, {})
    const offResult = await offHandle.tickNow()
    offHandle.stop()
    handles = handles.filter((candidate) => candidate !== offHandle)

    // then default off: no freshness interval and tickNow skips it
    expect(offScheduler.timers).toHaveLength(2)
    expect(offResult.freshness).toBeUndefined()
    expect(offFake.freshnessDeps).toHaveLength(0)

    // given freshness interval configured
    const { handle, scheduler, fake } = startFake({}, { freshnessIntervalMs: 5_000 })

    // when its interval fires
    scheduler.fire(2)
    await flushMicrotasks()

    // then freshness ran once on the third interval
    expect(scheduler.timers.map((timer) => timer.ms)).toEqual([60_000, 3_600_000, 5_000])
    expect(fake.freshnessDeps).toHaveLength(1)
    expect(handle.status().ticks.freshness).toBe(1)

    // when tickNow runs
    const result = await handle.tickNow()

    // then tickNow includes freshness because the interval is configured
    expect(result.freshness?.at).toBe(NOW)
    expect(fake.freshnessDeps).toHaveLength(2)
  })

  test("#given no root or incomplete watchers #when startDoriTimers runs #then a usage DoriSdkError refuses before any lock", () => {
    // given / when / then
    let caught: unknown
    try {
      startDoriTimers({ watchers: fakeWatchers().watchers })
    } catch (error) {
      caught = error
    }
    if (!(caught instanceof DoriSdkError)) throw new Error("expected a DoriSdkError")
    expect(caught.kind).toBe("usage")

    expect(() =>
      startDoriTimers({
        agentDir,
        watchers: { dutyTick: async (deps: DoriDaemonTickDeps) => dutyResult(deps) } as unknown as DoriDaemonWatchers,
      }),
    ).toThrow("watchers.dutyTick and watchers.hourlyTick")
  })
})

describe("dori daemon routes", () => {
  let agentDir = ""
  let doriRoot = ""
  let handles: DoriTimersHandle[] = []

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-dori-daemon-routes-"))
    doriRoot = join(agentDir, "opencode-port", "dori")
    handles = []
  })

  afterEach(() => {
    for (const handle of handles) handle.stop()
    handles = []
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given no timers status in ctx #when GET /dori/status runs #then daemon present shape with absent lock holder", () => {
    // given / when
    const routed = handleDoriDaemonRoute("/dori/status", "GET", { agentDir })

    // then
    expect(routed?.status).toBe(200)
    expect(routed?.body).toMatchObject({
      ok: true,
      daemonPresent: true,
      timers: { running: false },
      dutyStopPresent: false,
      lockHolder: null,
      loops: { dutyArmed: false, hourlyArmed: false },
    })
  })

  test("#given live timers and a per-tick lock file #when GET /dori/status runs #then armed loops and the tolerant lock holder, corrupt lock gives null", () => {
    // given
    const scheduler = createFakeScheduler()
    const handle = startDoriTimers({
      agentDir,
      watchers: fakeWatchers().watchers,
      setIntervalFn: scheduler.setIntervalFn,
      clearIntervalFn: scheduler.clearIntervalFn,
      now: () => NOW,
    })
    handles.push(handle)
    mkdirSync(join(doriRoot, "loop"), { recursive: true })
    writeFileSync(
      join(doriRoot, "loop", "lock.json"),
      `${JSON.stringify({ pid: 4242, hostname: "testhost", acquiredAt: NOW, token: "tok-1" })}\n`,
      "utf8",
    )

    // when
    const routed = handleDoriDaemonRoute("/dori/status", "GET", { agentDir, timersStatus: handle })

    // then
    expect(routed?.status).toBe(200)
    const body = routed?.body as Record<string, unknown>
    expect(body["daemonPresent"]).toBe(true)
    expect(body["loops"]).toEqual({ dutyArmed: true, hourlyArmed: true })
    expect(body["lockHolder"]).toEqual({ pid: 4242, hostname: "testhost", acquiredAt: NOW, token: "tok-1" })
    expect((body["timers"] as Record<string, unknown>)["running"]).toBe(true)

    // when the per-tick lock file is corrupt
    writeFileSync(join(doriRoot, "loop", "lock.json"), "not json\n", "utf8")
    const corrupt = handleDoriDaemonRoute("/dori/status", "GET", { agentDir, timersStatus: handle.status() })

    // then the read stays tolerant
    expect((corrupt?.body as Record<string, unknown>)["lockHolder"]).toBeNull()
  })

  test("#given a valid inbox body argument #when POST /dori/inbox runs #then 201 and the entry file exists under the dori root inbox", () => {
    // given / when
    const routed = handleDoriDaemonRoute("/dori/inbox", "POST", { doriRoot }, { ref: "lane-1", text: "hello lane", from: "cli" })

    // then
    expect(routed?.status).toBe(201)
    const body = routed?.body as Record<string, unknown>
    expect(body["ref"]).toBe("lane-1")
    expect(typeof body["id"]).toBe("string")
    expect((body["id"] as string).length).toBeGreaterThan(0)
    expect(existsSync(join(doriRoot, "inbox", "lane-1.jsonl"))).toBe(true)
    const entries = listInbox(doriRoot, "lane-1")
    expect(entries).toHaveLength(1)
    expect(entries[0]?.text).toBe("hello lane")
    expect(entries[0]?.from).toBe("cli")
  })

  test("#given a valid inbox body in ctx #when POST /dori/inbox runs #then 201 via the ctx body form", () => {
    // given / when
    const routed = handleDoriDaemonRoute("/dori/inbox", "POST", { doriRoot, body: { ref: "lane-2", text: "via ctx" } })

    // then
    expect(routed?.status).toBe(201)
    expect(listInbox(doriRoot, "lane-2").map((entry) => entry.text)).toEqual(["via ctx"])
  })

  test("#given an invalid inbox ref #when POST /dori/inbox runs #then 400 and nothing is written", () => {
    // given / when
    const routed = handleDoriDaemonRoute("/dori/inbox", "POST", { doriRoot }, { ref: "../evil", text: "hello" })

    // then
    expect(routed?.status).toBe(400)
    expect((routed?.body as Record<string, unknown>)["error"]).toContain("invalid inbox ref")
    expect(existsSync(join(doriRoot, "inbox"))).toBe(false)
  })

  test("#given empty or missing inbox text #when POST /dori/inbox runs #then 400 for each", () => {
    // given / when
    const empty = handleDoriDaemonRoute("/dori/inbox", "POST", { doriRoot }, { ref: "lane-1", text: "   " })
    const missing = handleDoriDaemonRoute("/dori/inbox", "POST", { doriRoot }, { ref: "lane-1" })
    const nonObject = handleDoriDaemonRoute("/dori/inbox", "POST", { doriRoot }, "hello")

    // then
    expect(empty?.status).toBe(400)
    expect((empty?.body as Record<string, unknown>)["error"]).toContain("text")
    expect(missing?.status).toBe(400)
    expect(nonObject?.status).toBe(400)
    expect(listInbox(doriRoot)).toEqual([])
  })

  test("#given an unknown path #when the route handler runs #then undefined so the integrator falls through", () => {
    // given / when / then
    expect(handleDoriDaemonRoute("/nope", "GET", { agentDir })).toBeUndefined()
    expect(handleDoriDaemonRoute("/dori/unknown", "POST", { agentDir })).toBeUndefined()
    expect(handleDoriDaemonRoute("/deliveries", "GET", { agentDir })).toBeUndefined()
  })

  test("#given known paths with the wrong method #when the route handler runs #then the 405 shape", () => {
    // given / when
    const cases: Array<[string, string]> = [
      ["/dori/inbox", "GET"],
      ["/dori/status", "POST"],
      ["/mesh/status", "DELETE"],
    ]

    // then
    for (const [path, method] of cases) {
      expect(handleDoriDaemonRoute(path, method, { agentDir })).toEqual({
        status: 405,
        body: { error: "method not allowed" },
      })
    }
  })

  test("#given a device registry #when GET /mesh/status runs #then the registry count with the degraded minimal note", () => {
    // given / when empty registry
    const empty = handleDoriDaemonRoute("/mesh/status", "GET", { agentDir })

    // then
    expect(empty?.status).toBe(200)
    expect(empty?.body).toMatchObject({ ok: true, present: 0, devices: 0, hostBinaryPresent: false, degraded: true })

    // given two enrolled devices
    saveRegistry(agentDir, [
      { deviceID: "device-alpha-1234", enrolledAt: ENROLLED_AT },
      { deviceID: "device-beta-5678", enrolledAt: ENROLLED_AT },
    ])

    // when
    const routed = handleDoriDaemonRoute("/mesh/status", "GET", { agentDir })

    // then
    expect(routed?.status).toBe(200)
    const body = routed?.body as Record<string, unknown>
    expect(body["ok"]).toBe(true)
    expect(body["devices"]).toBe(2)
    expect(body["present"]).toBe(2)
    expect(body["hostBinaryPresent"]).toBe(false)
    expect(body["degraded"]).toBe(true)
    expect(String(body["note"])).toContain("mesh_status")
  })
})
