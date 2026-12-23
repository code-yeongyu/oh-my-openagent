import { describe, expect, test } from "bun:test"
import { connectDeviceService, LocalApiError, type Timers } from "../src/device-service.ts"
import type { LocalApiClient } from "../src/local-api/client.ts"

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
