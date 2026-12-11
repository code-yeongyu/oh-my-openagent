import { afterEach, describe, expect, test } from "bun:test"

import { HostSessionClient, HostSessionDetachedError } from "./session-client"
import { childOpenInput, sessionClientHarness } from "./session-client.test-support"
import { createSenpiRpcClient } from "./session-transport"
import { FAKE_HOST_KEY_ROOT } from "./__fixtures__/fake-host-key-root"

const harness = sessionClientHarness()
afterEach(harness.release)

async function observedWithin(signal: Promise<void>): Promise<boolean> {
  const deadline = Promise.withResolvers<boolean>()
  const timer = setTimeout(() => deadline.resolve(false), 1_000)
  try {
    return await Promise.race([signal.then(() => true), deadline.promise])
  } finally {
    clearTimeout(timer)
  }
}

describe("HostSessionClient connection lifetime", () => {
  test("#given the host stops with a close in flight #when the connection drops #then the close settles at the transport loss, not at the request deadline", async () => {
    const host = await harness.fakeHost()
    const client = harness.hostClient(host)
    await client.open(childOpenInput("/tmp/sessions/lifetime-host-gone-close.jsonl"))
    await host.waitForConnections(1)
    host.withholdReply("close_session")
    const requested = host.waitForCommand("close_session")
    const closing = client.close()
    try {
      await requested
      // The host process dies before it can answer the close: the socket drops.
      host.cutConnections()
      const settled = await observedWithin(closing.then(() => undefined))
      expect(settled).toBe(true)
      expect(await closing).toBe(false)
    } finally {
      host.cutConnections()
      await closing.catch(() => undefined)
    }
    expect(host.connections).toBe(0)
  })

  test("#given an unacknowledged close_session #when teardown detaches #then it releases the in-flight close transport", async () => {    const host = await harness.fakeHost()
    const client = harness.hostClient(host)
    await client.open(childOpenInput("/tmp/sessions/lifetime-unacknowledged-close.jsonl"))
    await host.waitForConnections(1)
    host.withholdReply("close_session")
    const requested = host.waitForCommand("close_session")
    const released = host.waitForConnections(0)
    const closing = client.close().catch(() => undefined)
    try {
      await requested
      await client.detach()
      expect(await observedWithin(released)).toBe(true)
      expect(host.connections).toBe(0)
      await closing
    } finally {
      host.cutConnections()
      await closing
    }
  })

  test("#given an open still dialing #when teardown detaches #then the open ends refused and leaves no connection on the host", async () => {
    // given: the dial is held after the client exists and before it is bound, the window a slow transport widens (#14906)
    const host = await harness.fakeHost()
    const dialing = Promise.withResolvers<void>()
    const continueDial = Promise.withResolvers<void>()
    const client = new HostSessionClient({
      keyRoot: FAKE_HOST_KEY_ROOT,
      socketPath: host.socketPath,
      ports: {
        probeProtocolInfo: () => host.probeProtocolInfo(),
        createClient: async (options) => {
          const rpc = await createSenpiRpcClient(options)
          const start = rpc.start.bind(rpc)
          rpc.start = async () => {
            dialing.resolve()
            await continueDial.promise
            await start()
          }
          return rpc
        },
      },
    })
    const pending = client.open(childOpenInput("/tmp/sessions/lifetime-detach-while-dialing.jsonl")).then(
      () => "opened",
      (error: unknown) => error,
    )
    try {
      await dialing.promise

      // when
      await client.detach()
      continueDial.resolve()
      const outcome = await pending

      // then
      expect(outcome).toBeInstanceOf(HostSessionDetachedError)
      await host.waitForConnections(0)
      expect(host.commands.filter((command) => command.type === "open_session")).toHaveLength(0)
    } finally {
      continueDial.resolve()
      await pending
      await client.detach()
    }
  })

  for (const ending of ["park", "close"] as const) {
    test(`#given an attached task session #when the host sends ${ending} #then public client occupancy returns to baseline`, async () => {
      // given
      const host = await harness.fakeHost()
      const baseline = host.connections
      const client = harness.hostClient(host)
      const path = `/tmp/sessions/lifetime-${ending}.jsonl`
      const opened = await client.open(childOpenInput(path))
      await host.waitForConnections(baseline + 1)
      const released = host.waitForConnections(baseline)

      // when
      if (ending === "park") host.evict(path)
      else host.closeSession(opened.sessionId, "host_shutdown")

      // then
      const returnedToBaseline = await observedWithin(released)
      expect(host.connections).toBe(baseline)
      expect(returnedToBaseline).toBe(true)
      expect(client.sessionId).toBeUndefined()
    })
  }

  test("#given two sessions sharing a host with one mid-attach #when the other closes #then the survivor stays connected and attaches", async () => {
    // given
    const host = await harness.fakeHost()
    const first = harness.hostClient(host)
    const opened = await first.open(childOpenInput("/tmp/sessions/lifetime-first.jsonl"))
    const attaching = Promise.withResolvers<void>()
    const continueAttach = Promise.withResolvers<void>()
    const survivor = new HostSessionClient({
      keyRoot: FAKE_HOST_KEY_ROOT,
      socketPath: host.socketPath,
      ports: {
        probeProtocolInfo: () => host.probeProtocolInfo(),
        createClient: async (options) => {
          const client = await createSenpiRpcClient(options)
          const open = client.openSession.bind(client)
          client.openSession = async (input) => {
            attaching.resolve()
            await continueAttach.promise
            return open(input)
          }
          return client
        },
      },
    })
    const pending = survivor.open(childOpenInput("/tmp/sessions/lifetime-survivor.jsonl"))
    try {
      await attaching.promise
      await host.waitForConnections(2)
      const firstReleased = host.waitForConnections(1)

      // when
      host.closeSession(opened.sessionId, "host_shutdown")

      // then
      const firstDisconnected = await observedWithin(firstReleased)
      expect(host.connections).toBe(1)
      expect(firstDisconnected).toBe(true)
      continueAttach.resolve()
      const attached = await pending
      expect(survivor.sessionId).toBe(attached.sessionId)
      expect((await survivor.getState()).sessionId).toBe(`durable-${attached.sessionId}`)
      expect(host.connections).toBe(1)
    } finally {
      continueAttach.resolve()
      await pending
      await survivor.detach()
    }
  })

  test("#given a retained session parked by the host #when another client reopens its path #then it remains revivable", async () => {
    // given
    const host = await harness.fakeHost()
    const first = harness.hostClient(host)
    const path = "/tmp/sessions/lifetime-revival.jsonl"
    await first.open(childOpenInput(path))
    const released = host.waitForConnections(0)
    host.evict(path)
    expect(await observedWithin(released)).toBe(true)

    // when
    const revived = harness.hostClient(host)
    const opened = await revived.open(childOpenInput(path))

    // then
    expect(revived.sessionId).toBe(opened.sessionId)
    expect(host.connections).toBe(1)
    expect(host.commands.filter((command) => command.type === "close_session")).toHaveLength(0)
  })

  test("#given a detached client #when a caller reads it through a promise catch #then every command rejects instead of throwing in place", async () => {
    // given: callers such as handle.ts sessionIdle guard these reads with .catch(), which cannot see a synchronous throw (#8462)
    const host = await harness.fakeHost()
    const client = harness.hostClient(host)
    await client.open(childOpenInput("/tmp/sessions/lifetime-detached-reads.jsonl"))
    await client.detach()

    // when
    const outcomes = await Promise.all([
      client.getState().catch((error: unknown) => error),
      client.send({ type: "abort" }).catch((error: unknown) => error),
      client.getEntries().catch((error: unknown) => error),
      client.getAvailableModels().catch((error: unknown) => error),
      client.switchSession("/tmp/sessions/lifetime-detached-switch.jsonl").catch((error: unknown) => error),
    ])

    // then
    for (const outcome of outcomes) expect(outcome).toBeInstanceOf(HostSessionDetachedError)
  })

  test("#given a host refusing close_session #when close fails #then the client still releases its public connection", async () => {
    // given
    const host = await harness.fakeHost()
    const client = harness.hostClient(host)
    await client.open(childOpenInput("/tmp/sessions/lifetime-refused-close.jsonl"))
    await host.waitForConnections(1)
    host.failReply("close_session", "host_draining")
    const released = host.waitForConnections(0)

    // when
    const refusal = await client.close().then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(refusal).toBeInstanceOf(Error)
    expect(String(refusal)).toContain("host_draining")

    // then
    const disconnected = await observedWithin(released)
    expect(host.connections).toBe(0)
    expect(disconnected).toBe(true)
  })
})
