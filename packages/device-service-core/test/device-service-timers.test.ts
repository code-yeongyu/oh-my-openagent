import { afterEach, describe, expect, test } from "bun:test"
import {
  connectDeviceService,
  type DeviceService,
  LocalApiError,
  NotSentError,
  UnsettledCommandError,
} from "../src/index.ts"
import { connectLocalApi } from "../src/local-api/client.ts"
import { realTimers } from "../src/timers.ts"
import { type FakeClock, fakeClock } from "./local-api/conformance/fake-clock.ts"
import type { FakeOwner } from "./local-api/conformance/fake-owner.ts"
import { defaultWorld, PEER, SESSION_ID, type World } from "./local-api/conformance/world.ts"
import { cleanup, startModeOwner as startMode } from "./local-api/support.ts"

// The device service's clock seam (design one-remote-module v6 section 9): every wait of a connection, the local API's
// handshake and request bounds included, runs on the `timers` it was given, so each bound fires on a fake clock.

const services: DeviceService[] = []

afterEach(async () => {
  for (const service of services.splice(0)) service.close()
  await cleanup()
})

const serviceOn = async (owner: FakeOwner, clock: FakeClock): Promise<DeviceService> => {
  const service = await connectDeviceService({ version: "5.1.70", stateDir: owner.stateDir, timers: clock })
  services.push(service)
  return service
}

const outcomeOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "settled",
    (error: unknown) =>
      error instanceof LocalApiError ? error.code : error instanceof Error ? error.message : String(error),
  )

test.each([2 ** 31, Number.POSITIVE_INFINITY])(
  "#given a wait of %p ms #when it is armed #then it does not fire at once",
  async (ms) => {
    const fired: string[] = []
    const cancel = realTimers.after(ms, () => fired.push("long"))
    // A timer that Node or Bun cannot hold fires after 1 ms, so before this one.
    await new Promise<void>((resolve) => realTimers.after(20, resolve))
    cancel()
    expect(fired).toEqual([])
  },
)

describe("device service clock seam", () => {
  test("the handshake bound runs on the given timers", async () => {
    const clock = fakeClock()
    const { owner, withheld } = await startMode("silent-handshake")
    const connecting = outcomeOf(connectDeviceService({ version: "5.1.70", stateDir: owner.stateDir, timers: clock }))
    await withheld("welcome")
    clock.advance(10_000)
    expect(await connecting).toBe("handshake_timeout")
  })

  test("the request bound runs on the given timers", async () => {
    const clock = fakeClock()
    const { owner, withheld } = await startMode("silent-requests")
    const service = await serviceOn(owner, clock)
    const asking = outcomeOf(service.devices())
    await withheld("response")
    clock.advance(30_000)
    expect(await asking).toBe("request_timeout")
  })

  test("an endpoint command with no final state fails at its 120 s bound on the given timers", async () => {
    const clock = fakeClock()
    const world: World = {
      ...defaultWorld(),
      endpoints: { [PEER]: ["ZW5kcG9pbnQta2V5LTAwMQ"] },
      primary: { [PEER]: "ZW5kcG9pbnQta2V5LTAwMQ" },
      endpointCommand: { data: {}, outcome: defaultWorld().sessions[0]?.outcome ?? [] },
    }
    const { owner, withheld } = await startMode("ack-no-final", world)
    const service = await serviceOn(owner, clock)
    const sending = outcomeOf(service.endpointCommand(PEER, { type: "prompt", message: "hi" }))
    await withheld("final_state")
    await service.status()
    clock.advance(119_999)
    expect(clock.armed()).toBe(1)
    clock.advance(1)
    expect(await sending).toMatch(/^no final state for endpoint command \S+ within 120000 ms$/)
  })

  // omo#14130 review round 5 (L1): a lookup that never answers ends at the caller's waitMs, with nothing sent.
  test("an endpoint command whose lookup never answers fails not_sent at the caller's waitMs", async () => {
    const clock = fakeClock()
    const { owner, withheld } = await startMode("silent-requests")
    const service = await serviceOn(owner, clock)
    const sending = service.endpointCommand(PEER, { type: "prompt", message: "hi" }, { waitMs: 5_000 }).then(
      () => "settled",
      (error: unknown) => error,
    )
    await withheld("response")
    clock.advance(5_000)
    const failed = await sending
    expect(failed).toBeInstanceOf(NotSentError)
    expect((failed as NotSentError).code).toBe("request_timeout")
  })

  // omo#14130 review round 5 (M1): a direct session command honors the caller's waitMs too.
  test("a direct session command with a waitMs fails at that bound on the given timers", async () => {
    const clock = fakeClock()
    const { owner, withheld } = await startMode("ack-no-final")
    const service = await serviceOn(owner, clock)
    const listed = defaultWorld().sessions[0]
    if (listed === undefined) throw new Error("the default world lists no session")
    const sending = outcomeOf(
      service.sessionCommand(
        listed.device,
        listed.session_id,
        { type: "set_session_name", name: "n" },
        { waitMs: 5_000 },
      ),
    )
    await withheld("final_state")
    await service.status()
    clock.advance(5_000)
    expect(await sending).toMatch(/^no final state for endpoint command \S+ within 5000 ms$/)
  })

  // omo#14130 review round 3 (M1): a caller's waitMs bounds an endpoint command, the lookup before it included.
  test("an endpoint command with a waitMs fails at that bound on the given timers", async () => {
    const clock = fakeClock()
    const world: World = {
      ...defaultWorld(),
      endpoints: { [PEER]: ["ZW5kcG9pbnQta2V5LTAwMQ"] },
      primary: { [PEER]: "ZW5kcG9pbnQta2V5LTAwMQ" },
      endpointCommand: { data: {}, outcome: defaultWorld().sessions[0]?.outcome ?? [] },
    }
    const { owner, withheld } = await startMode("ack-no-final", world)
    const service = await serviceOn(owner, clock)
    const sending = outcomeOf(service.endpointCommand(PEER, { type: "prompt", message: "hi" }, { waitMs: 5_000 }))
    await withheld("final_state")
    await service.status()
    clock.advance(5_000)
    expect(await sending).toMatch(/^no final state for endpoint command \S+ within \d+ ms$/)
  })

  test("a wake command with no final state fails at its 120 s bound on the given timers", async () => {
    const clock = fakeClock()
    const { owner } = await startMode("ack-no-final")
    // The fake owner takes no wake target, so the seam acknowledges the wake and no command state ever follows.
    const service = await connectDeviceService({
      version: "5.1.70",
      stateDir: owner.stateDir,
      timers: clock,
      minimums: { wakeMark: "1.4.0", singleLocate: "1.4.0" },
      connect: async (options) => {
        const client = await connectLocalApi(options)
        return { ...client, commandTo: async (_target, _rpc, commandId) => commandId ?? "" }
      },
    })
    services.push(service)
    const waking = outcomeOf(service.wakeCommand(PEER, "dur-1", { type: "prompt", message: "hi" }))
    await service.status()
    clock.advance(119_999)
    expect(clock.armed()).toBe(1)
    clock.advance(1)
    expect(await waking).toMatch(/^no final state for endpoint command \S+ within 120000 ms$/)
  })

  test("a command on a live attach with no final state fails request_timeout at its bound on the given timers", async () => {
    const clock = fakeClock()
    const { owner, withheld } = await startMode("ack-no-final")
    const service = await serviceOn(owner, clock)
    const attach = await service.attach(PEER, SESSION_ID)
    await attach.snapshot
    const defaulted = attach.command({ type: "get_state" }).catch((error: unknown) => error)
    const bounded = attach.command({ type: "get_messages" }, { waitMs: 30_000 }).catch((error: unknown) => error)
    await withheld("final_state")
    await service.status()
    clock.advance(29_999)
    expect(clock.armed()).toBe(2)
    clock.advance(1)
    const read = await bounded
    expect(read).toBeInstanceOf(LocalApiError)
    expect((read as LocalApiError).code).toBe("request_timeout")
    // Its id is kept: the command was sent, so its outcome may still arrive.
    expect((read as LocalApiError).command_id).toEqual(expect.any(String))
    clock.advance(89_999)
    expect(clock.armed()).toBe(1)
    clock.advance(1)
    expect(await outcomeOf(Promise.reject(await defaulted))).toBe("request_timeout")
  })

  // omo#14130: a timed-out command names the last progress state it saw, so a caller tells "delivered, reply lost" from
  // "never left this device".
  test.each([
    ["transport_confirmed", ["queued", "transport_confirmed"], true],
    ["queued", ["queued"], false],
  ] as const)("a command whose last state was %s times out with delivered %p", async (last, states, delivered) => {
    const clock = fakeClock()
    const world: World = {
      ...defaultWorld(),
      sessions: defaultWorld().sessions.map((s) => ({
        ...s,
        outcome: states.map((state) => ({ state, retryable: false })),
      })),
    }
    const { owner, withheld } = await startMode("ack-no-final", world)
    const service = await serviceOn(owner, clock)
    const attach = await service.attach(PEER, SESSION_ID)
    await attach.snapshot
    const sent = attach.command({ type: "get_state" }, { waitMs: 45_000 }).catch((error: unknown) => error)
    await withheld("final_state")
    await service.status()
    clock.advance(45_000)
    const timedOut = await sent
    expect(timedOut).toBeInstanceOf(UnsettledCommandError)
    expect(timedOut).toMatchObject({ code: "request_timeout", progress: last, delivered })
  })

  test.each(["already detached", "connection lost during commandTo"])(
    "#given %s #when the command fails closed #then only a call to commandTo counts as written",
    async (scenario) => {
      const { owner } = await startMode("ack-no-final")
      const calls: (string | undefined)[] = []
      const service = await connectDeviceService({
        version: "5.1.70",
        stateDir: owner.stateDir,
        connect: async (options) => {
          const client = await connectLocalApi(options)
          return {
            ...client,
            commandTo: async (_target, _rpc, commandId) => {
              calls.push(commandId)
              throw new LocalApiError("closed", "connection lost")
            },
          }
        },
      })
      services.push(service)
      const attached = await service.attach(PEER, SESSION_ID)
      await attached.snapshot
      if (scenario === "already detached") await attached.detach()
      const failure = await attached.command({ type: "prompt", message: "once" }).catch((error: unknown) => error)
      if (!(failure instanceof LocalApiError)) throw Error("expected a closed connection")
      expect(failure.code).toBe("closed")
      if (scenario === "already detached") {
        expect(calls).toHaveLength(0)
        expect(failure).toMatchObject({ written: false })
        expect(failure.command_id).toBeUndefined()
      } else {
        expect(calls).toEqual([expect.any(String)])
        expect(failure).toMatchObject({ written: true, command_id: calls[0] })
      }
    },
  )

  test("a command in flight when its attach ends waits 30 s on the given timers", async () => {
    const clock = fakeClock()
    const { owner, withheld } = await startMode("ack-no-final")
    const service = await serviceOn(owner, clock)
    const attach = await service.attach(PEER, SESSION_ID)
    await attach.snapshot
    const commanding = attach.command({ type: "get_state" }).catch((error: unknown) => error)
    await withheld("final_state")
    await attach.detach()
    clock.advance(29_999)
    // The drain bound and the command's own 120 s wait; the drain fires first.
    expect(clock.armed()).toBe(2)
    clock.advance(1)
    expect(await commanding).toMatchObject({
      code: "closed",
      reason: "the attach ended before the command settled: detached",
      command_id: expect.any(String),
      written: true,
    })
  })
})
