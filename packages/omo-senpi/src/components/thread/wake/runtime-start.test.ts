import { afterEach, describe, expect, test } from "bun:test"
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { createFakeDeliveryService } from "../consumer/testing/fake-delivery-service"
import { createGatewayStore, type GatewayStore } from "../gateway/store"
import { assertNoOpenHandlesUnder } from "../gateway/testing/harness"
import { startThreadWakeAtSession, wakeHostIdleExitMs, type ThreadWakeLatch, type ThreadWakeOptions } from "./runtime"
import { recordUnloadEffect, writeSessionFile } from "./testing/fake-wake-host"
import { shortTempDir } from "../../../../test-support/short-tmp"
import { reachableAfterCollection } from "../../../../test-support/retention"

// A carrier that carries nothing arms no sweep timer (design A3.1.4; #13455's MEDIUM and its delta review), the
// delivery consumer beside it is started again after it dies (#13457's MEDIUM), and the ensured host's idle-exit
// setting is read with a warning when the configuration cannot be (#13456's delta review).

/** A scope that runs its callback in the caller's context: these tests start the wake outside any session callback. */
const directScope = { runInAsyncScope: <T>(fn: () => T): T => fn() }

const latches: ThreadWakeLatch[] = []
const made: string[] = []
function tempDir(prefix: string): string {
  const dir = shortTempDir(prefix)
  made.push(dir)
  return dir
}

// A store a test hands to the wake is the test's to close (stop() disposes only a store it created); an open store keeps
// its database files open, and win32 then refuses to remove the directory (EBUSY).
const stores: GatewayStore[] = []
function openStore(agentDir: string): GatewayStore {
  const store = createGatewayStore({ agentDir })
  stores.push(store)
  return store
}

afterEach(async () => {
  for (const latch of latches.splice(0)) for (const running of latch.running?.values() ?? []) await running.stop()
  for (const store of stores.splice(0)) await store.dispose()
  for (const dir of made.splice(0)) {
    assertNoOpenHandlesUnder(dir)
    rmSync(dir, { recursive: true, force: true })
    expect(existsSync(dir)).toBe(false)
  }
})

function start(agentDir: string, options: Partial<ThreadWakeOptions>, warn: (line: string) => void = () => undefined) {
  const latch: ThreadWakeLatch = {}
  latches.push(latch)
  startThreadWakeAtSession(
    { mode: "tui" },
    {
      options: {
        env: { HOME: agentDir },
        latch,
        engineVersion: "2026.12.1",
        minimumEngine: "2026.12.1",
        connect: () => Promise.reject(new Error("no carrier may open a session")),
        loadConfig: () => ({ config: {} }),
        ...options,
      },
      agentDir: () => agentDir,
      sessionsDirectory: () => join(agentDir, "sessions"),
      cwd: () => agentDir,
      engineVersion: "2026.12.1",
      ensureHost: undefined,
      logger: { warn },
      scope: directScope,
    },
  )
  return latch.running?.get(agentDir)
}

describe("what the running wake keeps of the session that started it", () => {
  test("#given a session's registration started the process wake #when nothing else holds that registration #then the latched wake keeps none of its closures and stays running", async () => {
    const agentDir = tempDir("omo-wake-owner-")
    const latch: ThreadWakeLatch = {}
    latches.push(latch)
    const store = openStore(agentDir)
    // Built outside the session's scope: the wake keeps its options and logger, which must not share that scope.
    const options: ThreadWakeOptions = {
      env: { HOME: agentDir },
      latch,
      store,
      engineVersion: "2026.12.1",
      minimumEngine: "2026.12.1",
      connect: () => Promise.reject(new Error("no carrier may open a session")),
      deliveries: async () => undefined,
      schedule: () => () => undefined,
      loadConfig: () => ({ config: {} }),
    }
    const logger = { warn: () => undefined }
    const registration = (() => {
      const session = { agentDir, cwd: agentDir }
      startThreadWakeAtSession(
        { mode: "tui" },
        {
          options,
          agentDir: () => session.agentDir,
          sessionsDirectory: () => join(session.agentDir, "sessions"),
          cwd: () => session.cwd,
          engineVersion: "2026.12.1",
          ensureHost: undefined,
          logger,
          scope: directScope,
        },
      )
      return new WeakRef(session)
    })()

    expect(await reachableAfterCollection([registration])).toBe(0)
    expect(latch.running?.get(agentDir)).toBeDefined()
  })
})

describe("a running wake over an empty wake table", () => {
  test("#given an engine at the wake minimum and an empty wake table #when the wake starts and its start read has settled #then no sweep timer is armed", async () => {
    const agentDir = tempDir("omo-wake-runtime-")
    const scheduled: number[] = []
    const store = openStore(agentDir)
    const running = start(agentDir, {
      store,
      deliveries: async () => undefined,
      schedule: (_run, ms) => {
        scheduled.push(ms)
        return () => undefined
      },
    })
    expect(running).toBeDefined()
    await running?.ready
    // The carrier's own start read queued before any list of ours, and the store serialises its reads, so once
    // this one settles the start read has settled too - the assertion below can no longer race it.
    await store.woken.list()
    expect(scheduled).toEqual([])
    await running?.stop()
  })
})

describe("the ensured host's idle-exit setting", () => {
  test("#given a configuration the loader cannot read #when the idle exit is asked for #then the failure is warned once per read and the spec's default runs", async () => {
    let broken = true
    const warnings: string[] = []
    const read = wakeHostIdleExitMs(
      {
        loadConfig: () => {
          if (broken) throw new Error("the configuration is broken")
          return { config: { task: { host_idle_exit_ms: 120_000 } } }
        },
      },
      () => process.cwd(),
      (line) => {
        warnings.push(line)
      },
    )
    expect(read()).toBeUndefined()
    expect(warnings).toHaveLength(1)
    broken = false
    expect(read()).toBe(120_000)
    expect(warnings).toHaveLength(1)
  })
})

describe("a wake that throws", () => {
  test("#given a carrier whose wake throws #when a send asks the running wake for it #then the failure is warned with the session id instead of vanishing with the caller's catch", async () => {
    const agentDir = tempDir("omo-wake-runtime-")
    writeSessionFile(join(agentDir, "sessions"), "t")
    const real = createGatewayStore({ agentDir })
    const warnings: string[] = []
    const running = start(
      agentDir,
      {
        store: {
          ...real,
          sessionWait: {
            ...real.sessionWait,
            read: async () => {
              throw new Error("the wait read failed")
            },
          },
        },
        deliveries: async () => undefined,
        schedule: () => () => undefined,
      },
      (line) => warnings.push(line),
    )

    await expect(running?.wake("t") ?? Promise.resolve()).rejects.toThrow("the wait read failed")

    expect(warnings).toEqual(["thread wake: t was not woken and is retried by the sweep: the wait read failed"])
    await running?.stop()
    await real.dispose()
  })
})

describe("the consumer retry loop's warnings", () => {
  test("#given a failure whose kind changes without a recovery #when each retry fails #then each new failure is warned once and a repeating one stays silent", async () => {
    const agentDir = tempDir("omo-wake-runtime-")
    const refusing = createFakeDeliveryService({ admitted: true })
    refusing.refuseServe("internal_error")
    let broken = true
    let refusals = 0
    let secondRefusal: () => void = () => undefined
    const refusedTwice = new Promise<void>((resolve, reject) => {
      secondRefusal = resolve
      const timer = setTimeout(() => reject(new Error("waited 5s for the second refused declaration")), 5_000)
      timer.unref?.()
      const original = secondRefusal
      secondRefusal = () => {
        clearTimeout(timer)
        original()
      }
    })
    const warnings: string[] = []
    let secondWarning: () => void = () => undefined
    const warnedTwice = new Promise<void>((resolve, reject) => {
      secondWarning = resolve
      const timer = setTimeout(() => reject(new Error("waited 5s for the changed failure's warning")), 5_000)
      timer.unref?.()
      const original = secondWarning
      secondWarning = () => {
        clearTimeout(timer)
        original()
      }
    })
    const timers: (() => void)[] = []
    const running = start(
      agentDir,
      {
        deliveries: async () => {
          if (broken) {
            broken = false
            throw new Error("the seam is broken")
          }
          return {
            ...refusing.port,
            serve: async (request: { readonly agent_dir: string; readonly v: number }) => {
              try {
                return await refusing.port.serve(request)
              } finally {
                refusals += 1
                if (refusals === 2) secondRefusal()
              }
            },
          }
        },
        schedule: (run) => {
          timers.push(run)
          return () => undefined
        },
      },
      (line) => {
        warnings.push(line)
        if (warnings.length === 2) secondWarning()
      },
    )
    await running?.ready
    expect(warnings).toHaveLength(1)
    timers.at(-1)?.()
    await warnedTwice
    expect(warnings).toHaveLength(2)
    timers.at(-1)?.()
    await refusedTwice
    expect(warnings).toHaveLength(2)
    await running?.stop()
  })
  test("#given a service that stays refused across retries #when three attempts fail and the service then recovers and fails again #then exactly one warning is written per stretch of failure", async () => {
    const agentDir = tempDir("omo-wake-runtime-")
    const warnings: string[] = []
    let healthy = false
    const bad = createFakeDeliveryService({ admitted: true })
    bad.refuseServe("forbidden")
    const good = createFakeDeliveryService({ admitted: true })
    good.ackServe({ wake: true })
    let serves = 0
    const servedHooks: ((count: number) => void)[] = []
    const servedAt = (n: number): Promise<void> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`waited 5s for serve #${n}`)), 5_000)
        timer.unref?.()
        servedHooks.push((count) => {
          if (count !== n) return
          clearTimeout(timer)
          resolve()
        })
      })
    const wrap = (port: ReturnType<typeof createFakeDeliveryService>["port"]) => ({
      ...port,
      serve: async (request: { readonly agent_dir: string; readonly v: number }) => {
        try {
          return await port.serve(request)
        } finally {
          serves += 1
          for (const hook of [...servedHooks]) hook(serves)
        }
      },
    })
    const timers: (() => void)[] = []
    let warn2: () => void = () => undefined
    const secondWarning = new Promise<void>((resolve, reject) => {
      warn2 = resolve
      const timer = setTimeout(() => reject(new Error("waited 5s for the second stretch's warning")), 5_000)
      timer.unref?.()
      const original = warn2
      warn2 = () => {
        clearTimeout(timer)
        original()
      }
    })
    const running = start(
      agentDir,
      {
        deliveries: async () => (healthy ? wrap(good.port) : wrap(bad.port)),
        schedule: (run) => {
          timers.push(run)
          return () => undefined
        },
      },
      (line) => {
        warnings.push(line)
        if (warnings.length === 2) warn2()
      },
    )
    await running?.ready
    expect(warnings).toHaveLength(1)
    for (const serve of [2, 3]) {
      const next = servedAt(serve)
      timers.at(-1)?.()
      await next
      expect(warnings).toHaveLength(1)
    }
    healthy = true
    const recovered = servedAt(4)
    timers.at(-1)?.()
    await recovered
    expect(await running?.admitIntake("device-b")).toBe("admitted")
    expect(warnings).toHaveLength(1)
    healthy = false
    good.drop()
    await good.port.closed
    timers.at(-1)?.()
    await secondWarning
    expect(warnings).toHaveLength(2)
    await running?.stop()
  })
})

describe("the consumer's stop against an in-flight retry", () => {
  test("#given a retry that opens a fresh service #when stop() runs before it settles #then the consumer that retry produces is closed, not left open", async () => {
    const agentDir = tempDir("omo-wake-runtime-")
    const first = createFakeDeliveryService({ admitted: true })
    first.ackServe({ wake: true })
    const timers: (() => void)[] = []
    let calls = 0
    let releasePort: () => void = () => undefined
    let fresh: ReturnType<typeof createFakeDeliveryService> | undefined
    // The store is handed over so stop() cannot dispose it: a disposed store would kill the racing retry on its
    // own (its first store call throws), closing the port without the fix and hiding the leak this test pins.
    const store = openStore(agentDir)
    const running = start(agentDir, {
      store,
      deliveries: async () => {
        calls += 1
        if (calls === 1) return first.port
        await new Promise<void>((resolve) => {
          releasePort = resolve
        })
        // A FRESH open service, never dropped: a consumer left open by the racing retry keeps it open forever,
        // so its closed promise settling is the discriminator a reused port could not give.
        fresh = createFakeDeliveryService({ admitted: true })
        fresh.ackServe({ wake: true })
        return fresh.port
      },
      schedule: (run) => {
        timers.push(run)
        return () => undefined
      },
    })
    await running?.ready
    first.drop()
    await first.port.closed
    timers.at(-1)?.()
    const stopped = running?.stop()
    releasePort()
    await stopped
    const closedInTime = await Promise.race([
      (fresh?.port.closed ?? Promise.resolve()).then(() => true),
      new Promise<false>((resolve) => {
        const timer = setTimeout(() => resolve(false), 5_000)
        timer.unref?.()
      }),
    ])
    expect(closedInTime).toBe(true)
    await expect(
      fresh?.inbound({
        command_id: "c-x",
        sender_device: "device-b",
        durable_id: "dur-anyone",
        record: { type: "admit_external_message" },
      }),
    ).rejects.toThrow("no consumer is declared")
  })
})

// #14273 follow-up: a wake that settles a closed session's rows answers `nothing_queued`; the drained marks those
// rows leave are reported then, not only at the next carry that ends.
describe("a wake that settles a closed session's intake", () => {
  test("#given a delivery from another device queued before a close on request #when the session is woken #then the wake answers nothing_queued and its drained mark is reported", async () => {
    const agentDir = tempDir("omo-wake-runtime-")
    const file = writeSessionFile(join(agentDir, "sessions"), "dur-closed", { cwd: tempDir("omo-wake-cwd-") })
    const service = createFakeDeliveryService({ admitted: true })
    service.ackServe({ wake: true })
    const outcomes: string[] = []
    const running = start(agentDir, {
      store: openStore(agentDir),
      deliveries: async () => service.port,
      onWake: (_durableId, outcome) => outcomes.push(outcome.kind),
    })
    await running?.ready
    await service.inbound({
      command_id: "c-1",
      sender_device: "device-b",
      durable_id: "dur-closed",
      record: {
        type: "admit_external_message",
        sessionId: "dur-closed",
        deliveryId: "d-1",
        text: "OMO_GATEWAY v=1\nsource=peer_agent\n\nd-1",
        displayText: "d-1",
        sender: { kind: "agent", session_id: "sender-on-b" },
        deliverAs: "followUp",
        chainCount: 1,
      },
    })
    recordUnloadEffect(file, "dur-closed", Date.now() + 1_000, "done")
    const drainedBefore = service.calls.filter((call) => call.type === "delivery.drained").length

    await running?.wake("dur-closed")

    expect(outcomes.at(-1)).toBe("retired")
    expect(service.calls.filter((call) => call.type === "delivery.drained").slice(drainedBefore)).toEqual([
      { type: "delivery.drained", sender_device: "device-b", session_id: "dur-closed", last_command_id: "c-1" },
    ])
    await running?.stop()
  })
})

// #12766 review L1: the production consumer reads the engine's own `threads.chainCountLimit` (senpi SettingsManager, the
// setting a running session admits a live thread call against), so a queued delivery past it is refused with the counts.
describe("the device's thread chain limit on the queued route", () => {
  test("#given this device's user set threads.chainCountLimit to 3 #when a record at hop 4 is handed to the production consumer #then it is refused chain_count_limit with the count and the limit", async () => {
    const agentDir = tempDir("omo-wake-runtime-")
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ threads: { chainCountLimit: 3 } }))
    writeSessionFile(join(agentDir, "sessions"), "dur-target", { cwd: tempDir("omo-wake-cwd-") })
    const service = createFakeDeliveryService({ admitted: true })
    service.ackServe({ wake: true })
    const running = start(agentDir, { store: openStore(agentDir), deliveries: async () => service.port })
    await running?.ready
    const reply = await service.inbound({
      command_id: "c-1",
      sender_device: "device-b",
      durable_id: "dur-target",
      record: {
        type: "admit_external_message",
        sessionId: "dur-target",
        deliveryId: "d-1",
        text: "OMO_GATEWAY v=1\nsource=peer_agent\n\nd-1",
        displayText: "d-1",
        sender: { kind: "agent", session_id: "sender-on-b" },
        deliverAs: "followUp",
        chainCount: 4,
      },
    })
    expect(reply.data).toEqual({ kind: "refused", reason: "chain_count_limit", chain_count: 4, limit: 3 })
    await running?.stop()
  })
})

describe("the consumer's connect-failure and rejected-start deaths", () => {
  test("#given a device service state directory nothing answers #when the wake starts on the production port #then the failure is warned once and a retry is armed through the runtime", async () => {
    const agentDir = tempDir("omo-wake-runtime-")
    const stateDir = tempDir("omo-wake-no-service-")
    const warnings: string[] = []
    const timers: (() => void)[] = []
    const running = start(
      agentDir,
      {
        deviceServiceStateDir: stateDir,
        schedule: (run) => {
          timers.push(run)
          return () => undefined
        },
      },
      (line) => {
        warnings.push(line)
      },
    )
    await running?.ready
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain("answered no delivery connection")
    expect(timers).toHaveLength(1)
    await running?.stop()
  })

  test("#given a deliveries seam that rejects #when the start fails and the retry fires #then the consumer is started again and serves", async () => {
    const agentDir = tempDir("omo-wake-runtime-")
    const service = createFakeDeliveryService({ admitted: true })
    service.ackServe({ wake: true })
    let broken = true
    let served = 0
    let firstServe: () => void = () => undefined
    const first = new Promise<void>((resolve, reject) => {
      firstServe = resolve
      setTimeout(
        () => reject(new Error("waited 5s for the consumer to serve after the rejected start")),
        5_000,
      ).unref?.()
    })
    const timers: (() => void)[] = []
    const running = start(agentDir, {
      deliveries: async () => {
        if (broken) {
          broken = false
          throw new Error("the seam is broken")
        }
        return {
          ...service.port,
          serve: async (request: { readonly agent_dir: string; readonly v: number }) => {
            const reply = await service.port.serve(request)
            served += 1
            if (served === 1) firstServe()
            return reply
          },
        }
      },
      schedule: (run) => {
        timers.push(run)
        return () => undefined
      },
    })
    await running?.ready
    expect(service.calls.filter((call) => call.type === "deliveries.serve")).toHaveLength(0)
    expect(timers).toHaveLength(1)
    timers.at(-1)?.()
    await first
    expect(service.calls.filter((call) => call.type === "deliveries.serve")).toHaveLength(1)
    await running?.stop()
  })
})
describe("a delivery consumer that dies", () => {
  test("#given a serving consumer whose connection the service drops #when the retry interval fires #then the consumer declares itself again on a new connection", async () => {
    const agentDir = tempDir("omo-wake-runtime-")
    const service = createFakeDeliveryService({ admitted: true })
    service.ackServe({ wake: true })
    const timers: (() => void)[] = []
    let served = 0
    let secondServe: () => void = () => undefined
    const second = new Promise<void>((resolve, reject) => {
      secondServe = resolve
      setTimeout(() => reject(new Error("waited 5s for the consumer to declare itself again")), 5_000).unref?.()
    })
    const running = start(agentDir, {
      deliveries: async () => ({
        ...service.port,
        serve: async (request) => {
          const reply = await service.port.serve(request)
          served += 1
          if (served === 2) secondServe()
          return reply
        },
      }),
      schedule: (run) => {
        timers.push(run)
        return () => undefined
      },
    })
    await running?.ready
    expect(served).toBe(1)
    const armed = timers.length
    service.drop()
    await service.port.closed
    expect(timers.length).toBe(armed + 1)
    timers.at(-1)?.()
    await second
    expect(service.calls.filter((call) => call.type === "deliveries.serve")).toHaveLength(2)
    await running?.stop()
  })

  test("#given a service that refuses the declaration #when the retry interval fires #then the consumer tries again", async () => {
    const agentDir = tempDir("omo-wake-runtime-")
    const service = createFakeDeliveryService({ admitted: true })
    service.refuseServe("forbidden")
    const timers: (() => void)[] = []
    let served = 0
    let secondServe: () => void = () => undefined
    const second = new Promise<void>((resolve, reject) => {
      secondServe = resolve
      setTimeout(
        () => reject(new Error("waited 5s for the consumer to declare itself after the refusal")),
        5_000,
      ).unref?.()
    })
    const running = start(agentDir, {
      deliveries: async () => ({
        ...service.port,
        serve: async (request) => {
          try {
            return await service.port.serve(request)
          } finally {
            served += 1
            if (served === 2) secondServe()
          }
        },
      }),
      schedule: (run) => {
        timers.push(run)
        return () => undefined
      },
    })
    await running?.ready
    expect(service.calls.filter((call) => call.type === "deliveries.serve")).toHaveLength(1)
    timers.at(-1)?.()
    await second
    expect(service.calls.filter((call) => call.type === "deliveries.serve")).toHaveLength(2)
    await running?.stop()
  })
})

describe("the wake's process scope", () => {
  // #13457's MEDIUM: the wake runtime loads through its sidecar from a session_start handler or a send, so a scope
  // created inside the sidecar would inherit the first importing session's handle ledger. component.ts captures it at
  // omo.js's module top level and passes it here; a direct caller's scope must be the one the carrier starts in.
  test("#given a caller-supplied process scope #when the wake starts #then the carrier starts inside that scope", async () => {
    const agentDir = tempDir("omo-wake-scope-")
    const latch: ThreadWakeLatch = {}
    latches.push(latch)
    const store = openStore(agentDir)
    const runs: number[] = []
    const scope = {
      runInAsyncScope: <T>(fn: () => T): T => {
        runs.push(1)
        return fn()
      },
    }
    const options: ThreadWakeOptions = {
      env: { HOME: agentDir },
      latch,
      store,
      engineVersion: "2026.12.1",
      minimumEngine: "2026.12.1",
      connect: () => Promise.reject(new Error("no carrier may open a session")),
      schedule: () => () => undefined,
    }
    startThreadWakeAtSession(
      { mode: "tui" },
      {
        options,
        agentDir: () => agentDir,
        sessionsDirectory: () => join(agentDir, "sessions"),
        cwd: () => agentDir,
        engineVersion: "2026.12.1",
        ensureHost: undefined,
        logger: { warn: () => undefined },
        scope,
      },
    )
    const running = latch.running?.get(agentDir)
    expect(running).toBeDefined()
    expect(runs.length).toBe(1)
    await running?.stop()
  })

  // #13456's MEDIUM M1: a send's wake reaches the carrier from the sending session's handler, so the renewal timer and
  // the woken session's connection it creates would land in that session's handle ledger and be reclaimed at its
  // shutdown. The wake must run in the process scope, as the carrier's start does.
  test("#given a wake started in a process scope #when a sending session's handler wakes a session #then the carrier's renewal timer is created in the process scope, not the sender's", async () => {
    const agentDir = tempDir("omo-wake-scope-")
    const latch: ThreadWakeLatch = {}
    latches.push(latch)
    const store = openStore(agentDir)
    const context = new AsyncLocalStorage<string>()
    const resource = context.run("process", () => new AsyncResource("omo-thread-wake-carrier-test"))
    const scheduledIn: (string | undefined)[] = []
    const options: ThreadWakeOptions = {
      env: { HOME: agentDir },
      latch,
      store,
      engineVersion: "2026.12.1",
      minimumEngine: "2026.12.1",
      connect: () => Promise.reject(new Error("no carrier may open a session")),
      schedule: () => {
        scheduledIn.push(context.getStore())
        return () => undefined
      },
    }
    startThreadWakeAtSession(
      { mode: "tui" },
      {
        options,
        agentDir: () => agentDir,
        sessionsDirectory: () => join(agentDir, "sessions"),
        cwd: () => agentDir,
        engineVersion: "2026.12.1",
        ensureHost: undefined,
        logger: { warn: () => undefined },
        scope: { runInAsyncScope: (fn) => resource.runInAsyncScope(fn) },
      },
    )
    const running = latch.running?.get(agentDir)
    expect(running).toBeDefined()
    await running?.ready
    const before = scheduledIn.length
    await context.run("sessionA-send", () => running?.wake("0198a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"))
    // The wake armed the renewal timer, and every timer the wake runtime armed belongs to the process scope.
    expect(scheduledIn.length).toBeGreaterThan(before)
    expect(scheduledIn.filter((owner) => owner !== "process")).toEqual([])
    await running?.stop()
  })
})
