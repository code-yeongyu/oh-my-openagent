import { describe, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { type DeviceService, deviceServiceEndpointPath } from "../src/device-service.ts"
import type { RegistrantEvent, RegistrantSchedule } from "../src/registrant.ts"
import { watchEndpointFile } from "../src/registrant-watch.ts"
import { recorder, registeredFor, root, start, useRegistrantWorld } from "./registrant-support.ts"

// #12385: four narrow gaps in the agent dir registrant, each driven through the registrant's own connect, schedule
// and watch seams with a service whose every answer the test releases.

useRegistrantWorld()

const DEVICE = "dev-x"

function liveStateDir(): string {
  const stateDir = join(root(), "device-service")
  const endpoint = deviceServiceEndpointPath(stateDir)
  mkdirSync(dirname(endpoint), { recursive: true, mode: 0o700 })
  writeFileSync(endpoint, "")
  return stateDir
}

type ScriptedService = {
  readonly service: DeviceService
  readonly registers: string[]
  readonly status: (deviceId: string | null) => void
  readonly holdNextRegister: () => () => void
}

function scriptedService(options: { readonly watchStatus?: () => Promise<() => void> } = {}): ScriptedService {
  const closed = Promise.withResolvers<void>()
  const registers: string[] = []
  let listener: ((status: unknown) => void) | undefined
  let held: Promise<void> | undefined
  const service = {
    registerEndpoints: async (agentDir: string) => {
      registers.push(agentDir)
      if (held !== undefined) {
        const wait = held
        held = undefined
        await wait
      }
    },
    watchStatus:
      options.watchStatus ??
      (async (next: (status: unknown) => void) => {
        listener = next
        return () => {}
      }),
    close: () => closed.resolve(),
    closed: closed.promise,
  }
  return {
    service: service as unknown as DeviceService,
    registers,
    status: (deviceId) => listener?.(deviceId === null ? {} : { device: { id: deviceId } }),
    holdNextRegister: () => {
      const release = Promise.withResolvers<void>()
      held = release.promise
      return () => release.resolve()
    },
  }
}

function manualSchedule() {
  const pending: { readonly run: () => void; readonly ms: number }[] = []
  const schedule: RegistrantSchedule = (run, ms) => {
    const entry = { run, ms }
    pending.push(entry)
    return () => {
      const at = pending.indexOf(entry)
      if (at >= 0) pending.splice(at, 1)
    }
  }
  const runNext = (): number | undefined => {
    const entry = pending.shift()
    entry?.run()
    return entry?.ms
  }
  return { schedule, runNext }
}

const noWatch = () => () => {}

describe("agent dir registrant gaps (#12385)", () => {
  test("#given a signed-out status while a register is in flight #when the same device is adopted again #then it registers again", async () => {
    // given
    const scripted = scriptedService()
    const seen = recorder()
    const first = seen.next(registeredFor(null), "the register at the proof")
    start({
      stateDir: liveStateDir(),
      onEvent: seen.onEvent,
      connect: async () => scripted.service,
      watchEndpoint: noWatch,
    })
    await first
    const release = scripted.holdNextRegister()
    scripted.status(DEVICE)
    scripted.status(null)
    const stale = seen.next(registeredFor(DEVICE), "the held register's success")
    release()
    await stale

    // when
    const again = seen.next(
      (event) => event.kind === "registered" && event.deviceId === DEVICE && scripted.registers.length === 3,
      "the register after the device came back",
    )
    scripted.status(DEVICE)

    // then
    await again
    expect(scripted.registers).toHaveLength(3)
  })

  test("#given a status subscribe that fails #when the connection holds #then a typed event is emitted and the connection is dropped to reconnect", async () => {
    // given
    const scripted = scriptedService({ watchStatus: () => Promise.reject(new Error("status.subscribe refused")) })
    const timers = manualSchedule()
    const seen = recorder()
    const failed = seen.next((event) => event.kind === "status_watch_failed", "the status subscribe failure")
    const dropped = seen.next((event) => event.kind === "disconnected", "the connection being dropped")

    // when
    start({
      stateDir: liveStateDir(),
      onEvent: seen.onEvent,
      connect: async () => scripted.service,
      schedule: timers.schedule,
      watchEndpoint: noWatch,
    })

    // then
    expect(await failed).toEqual({ kind: "status_watch_failed", reason: "status.subscribe refused" })
    await dropped
    expect(timers.runNext()).toBe(250)
  })

  test("#given a service that proves and closes before answering any register #when it keeps doing so #then reconnects walk the bounded retries and give up", async () => {
    // given
    let connects = 0
    const timers = manualSchedule()
    const seen = recorder()
    const gaveUp = seen.next((event) => event.kind === "gave_up", "the registrant giving up")
    const connect = async (): Promise<DeviceService> => {
      connects += 1
      // Bound the walk even if the registrant reconnects with no delay, so a regression fails instead of spinning.
      if (connects > 10) throw new Error("connect refused after 10 attempts")
      const scripted = scriptedService()
      scripted.holdNextRegister()
      scripted.service.close()
      return scripted.service
    }

    // when
    start({
      stateDir: liveStateDir(),
      onEvent: seen.onEvent,
      connect,
      schedule: timers.schedule,
      watchEndpoint: noWatch,
    })
    const delays: (number | undefined)[] = []
    for (let step = 0; step < 3; step += 1) {
      await seen.next(
        (event) =>
          event.kind === "disconnected" && seen.events.filter((e) => e.kind === "disconnected").length === step + 1,
        `close ${step + 1}`,
      )
      delays.push(timers.runNext())
    }

    // then
    await gaveUp
    expect(delays).toEqual([250, 1_000, 4_000])
    expect(connects).toBe(4)
  })

  test("#given a status subscribe refused while a register is held #when the held register answers before the close settles #then reconnects still walk the bounded retries and give up", async () => {
    // given: every connection refuses status.subscribe and its pending register answers after the refusal, before
    // service.closed settles (the half-closed socket still delivers it), as Kanye's real-socket probe showed (#12385)
    let connects = 0
    const timers = manualSchedule()
    const seen = recorder()
    const gaveUp = seen.next((event) => event.kind === "gave_up", "the registrant giving up")
    const connect = async (): Promise<DeviceService> => {
      connects += 1
      // Bound the walk even if the registrant reconnects with no delay, so a regression fails instead of spinning.
      if (connects > 10) throw new Error("connect refused after 10 attempts")
      const closed = Promise.withResolvers<void>()
      const register = Promise.withResolvers<void>()
      let registered: Promise<void> | undefined
      const service = {
        registerEndpoints: (_agentDir: string) => {
          registered = register.promise
          return registered
        },
        watchStatus: () => Promise.reject(new Error("status.subscribe refused")),
        close: () => {
          register.resolve()
          // The registrant's own handler on the register was attached first, so it runs before closed settles.
          void (registered ?? Promise.resolve()).then(() => closed.resolve())
        },
        closed: closed.promise,
      }
      return service as unknown as DeviceService
    }
    let nextClose = seen.next((event) => event.kind === "disconnected", "close 1")

    // when
    start({
      stateDir: liveStateDir(),
      onEvent: seen.onEvent,
      connect,
      schedule: timers.schedule,
      watchEndpoint: noWatch,
    })
    const delays: (number | undefined)[] = []
    const connectsAtClose: number[] = []
    for (let step = 0; step < 3; step += 1) {
      await nextClose
      expect(seen.events.filter((event) => event.kind === "registered")).toHaveLength(step + 1)
      connectsAtClose.push(connects)
      nextClose = seen.next((event) => event.kind === "disconnected", `close ${step + 2}`)
      const delay = timers.runNext()
      delays.push(delay)
      if (delay === undefined) break
    }

    // then
    expect(delays).toEqual([250, 1_000, 4_000])
    expect(connectsAtClose).toEqual([1, 2, 3])
    await nextClose
    await gaveUp
    expect(connects).toBe(4)
  })

  test("#given a directory watch that cannot arm #when the registrant starts #then it emits the error code", async () => {
    // given
    const seen = recorder()
    const failed = seen.next((event): event is RegistrantEvent => event.kind === "watch_failed", "the arm failure")

    // when
    start({
      stateDir: join(root(), "device-service"),
      onEvent: seen.onEvent,
      watchEndpoint: (endpoint, onChange, options) =>
        watchEndpointFile(endpoint, onChange, {
          ...options,
          watch: () => {
            throw Object.assign(new Error("no watches left"), { code: "ENOSPC" })
          },
        }),
    })

    // then
    expect(await failed).toEqual({ kind: "watch_failed", code: "ENOSPC" })
  })
})
