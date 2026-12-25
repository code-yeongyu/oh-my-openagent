import { afterEach, describe, expect, test } from "bun:test"
import { connectDeviceService, type DeviceService, LocalApiError, type Timers } from "../src/device-service.ts"
import { connectLocalApi, type LocalApiClient } from "../src/local-api/client.ts"
import { fakeClock } from "./local-api/conformance/fake-clock.ts"
import { startFakeOwner, type FakeOwner } from "./local-api/conformance/fake-owner.ts"
import { ok } from "./local-api/conformance/fake-owner-state.ts"
import { defaultWorld, PEER, SESSION_ID } from "./local-api/conformance/world.ts"
import { cleanup, freshStateDir } from "./local-api/support.ts"

function fakeTimers(): { readonly timers: Timers; readonly advance: (ms: number) => void } {
  let now = 0
  const pending = new Set<{ readonly at: number; readonly fn: () => void }>()
  return {
    timers: {
      now: () => now,
      after: (ms, fn) => {
        const entry = { at: now + Math.max(0, ms), fn }
        pending.add(entry)
        return () => {
          pending.delete(entry)
        }
      },
    },
    advance: (ms) => {
      now += ms
      for (const entry of [...pending]) {
        if (entry.at <= now) {
          pending.delete(entry)
          entry.fn()
        }
      }
    },
  }
}

function fakeClient(): LocalApiClient {
  return {
    welcome: {
      type: "welcome",
      v: 1,
      owner: "service",
      service_version: "0.1.57",
      capabilities: ["control"],
      state: { state: "connected", enabled: true },
      server_nonce: "n",
      server_proof: "p",
    } as unknown as LocalApiClient["welcome"],
    request: async (type) => {
      if (type === "session.attach") return { attach: "att-1" } as never
      return {} as never
    },
    onEvent: () => () => {},
    command: async () => "cmd-1",
    commandTo: async () => "cmd-1",
    list: () => new Promise(() => {}),
    read: () => new Promise(() => {}),
    oversizedLines: () => 0,
    openWork: () => ({ requests: 0, reads: 0, listings: 0 }),
    close: () => {},
    closed: new Promise(() => {}),
  }
}

describe("#13427 client-side deadlines for listing rounds and attached reads", () => {
  test("#given sessions.list never settles #when service.sessions() runs #then it rejects with LocalApiError request_timeout", async () => {
    const clock = fakeTimers()
    const service = await connectDeviceService({
      version: "5.1.99",
      connect: async () => fakeClient(),
      timers: clock.timers,
    })

    const listing = service.sessions()
    clock.advance(40_000)

    let caught: unknown
    try {
      await listing
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(LocalApiError)
    expect((caught as LocalApiError).code).toBe("request_timeout")
  })

  test("#given session.read never settles #when attach.read() runs #then it rejects with LocalApiError request_timeout", async () => {
    const clock = fakeTimers()
    const service = await connectDeviceService({
      version: "5.1.99",
      connect: async () => fakeClient(),
      timers: clock.timers,
    })

    const attached = await service.attach("dev-b", "sess-1")
    const reading = attached.read({ tail: 10 })
    clock.advance(40_000)

    let caught: unknown
    try {
      await reading
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(LocalApiError)
    expect((caught as LocalApiError).code).toBe("request_timeout")
  })
})

const owners: FakeOwner[] = []
const services: DeviceService[] = []

afterEach(async () => {
  for (const service of services.splice(0)) service.close()
  for (const owner of owners.splice(0)) await owner.stop()
  await cleanup()
})

const outcomeOf = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "settled",
    (error: unknown) => (error instanceof LocalApiError ? error.code : String(error)),
  )

async function waitUntil(condition: () => boolean, what: string): Promise<void> {
  const limit = Date.now() + 2_000
  while (!condition()) {
    if (Date.now() > limit) throw new Error(`waited 2 s for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 1))
  }
}

// Answers the query ACK but never sends its result events, so the client's watch stays until the caller's deadline fires.
async function stalledQueriesService(clock: ReturnType<typeof fakeClock>) {
  const owner = await startFakeOwner({
    stateDir: freshStateDir(),
    world: defaultWorld(),
    intercept: (_state, _conn, request) => {
      if (request.type === "sessions.list") return ok({ query_id: "q-stalled" })
      if (request.type === "session.read") return ok({ query_id: "r-stalled" })
      return undefined
    },
  })
  owners.push(owner)
  let client!: LocalApiClient
  const service = await connectDeviceService({
    version: "5.1.99",
    stateDir: owner.stateDir,
    timers: clock,
    connect: async (options) => (client = await connectLocalApi(options)),
  })
  services.push(service)
  return { client, service }
}

describe("a device-service deadline drops the query's watch from the client", () => {
  test("#given a listing round that never ends #when the listing deadline fires #then the client holds no listing watch", async () => {
    const clock = fakeClock()
    const { client, service } = await stalledQueriesService(clock)
    const listing = service.sessions()
    await waitUntil(() => client.openWork().listings === 1, "the listing watch")
    clock.advance(40_000)
    expect(await outcomeOf(listing)).toBe("request_timeout")
    expect(client.openWork()).toEqual({ requests: 0, reads: 0, listings: 0 })
  })

  test("#given a history read that never answers #when the read deadline fires #then the client holds no read watch", async () => {
    const clock = fakeClock()
    const { client, service } = await stalledQueriesService(clock)
    const attach = await service.attach(PEER, SESSION_ID)
    await attach.snapshot
    const reading = attach.read({ tail: 10 })
    await waitUntil(() => client.openWork().reads === 1, "the read watch")
    clock.advance(40_000)
    expect(await outcomeOf(reading)).toBe("request_timeout")
    expect(client.openWork()).toEqual({ requests: 0, reads: 0, listings: 0 })
  })
})
