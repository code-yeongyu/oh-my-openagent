import { describe, expect, test } from "bun:test"
import type { DeviceService, RemoteAttach } from "../../remote/index"
import { createDeviceServiceSessions } from "../../remote/port/device-service"
import { listingConnections } from "../../remote/port/listing-round"
import { createAttachPool } from "./attach-pool"

function fakeAttach() {
  let detached = 0
  let resolveDetached: (() => void) | undefined
  const detachedPromise = new Promise<void>((resolve) => {
    resolveDetached = resolve
  })
  const attached: RemoteAttach = {
    detached: detachedPromise,
    onEvent: () => () => undefined,
    command: async () => ({ command_id: "c", outcome: { state: "applied", response: {} } }),
    read: async () => ({ entries: [] }),
    detach: async () => {
      detached += 1
      resolveDetached?.()
    },
  } as unknown as RemoteAttach
  return {
    attached,
    detachedCount: () => detached,
  }
}

function fakeService(attachImpl: (device: string, key: string) => Promise<RemoteAttach>) {
  let resolveClosed: (() => void) | undefined
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })
  let closes = 0
  const conn = {
    closed,
    carriesWakeMark: false,
    takesSingleLocate: false,
    close: () => {
      closes += 1
    },
    attach: attachImpl,
    status: async () => ({ state: "connected" }),
    thisDevice: async () => ({ id: "dev-self", name: "self" }),
    devices: async () => [],
    sessions: async () => ({ rows: [], incomplete: [] }),
    locate: async (_d: string, id: string) => ({ key: id }),
  } as unknown as DeviceService
  return {
    conn,
    fireClosed: () => resolveClosed?.(),
    closeCount: () => closes,
  }
}

describe("remote attach pool, listing connections, and port connection lifecycle cleanup", () => {
  test("pool.clear() detaches idle attaches immediately and detaches in-flight attaches on release", async () => {
    const idleAttach = fakeAttach()
    const inFlightAttach = fakeAttach()
    let releaseSecondOpen: (() => void) | undefined
    const secondReady = new Promise<void>((resolve) => {
      releaseSecondOpen = resolve
    })
    const svc = fakeService(async () => idleAttach.attached)
    const pool = createAttachPool(
      async () => svc.conn,
      async (_conn, _device, sessionId) => {
        if (sessionId === "s-idle") return { attached: idleAttach.attached, key: "s-idle" }
        await secondReady
        return { attached: inFlightAttach.attached, key: "s-flight" }
      },
      60_000,
    )

    // Hold and release s-idle so it sits idle in the pool.
    const first = await pool.hold("dev-a", "s-idle")
    first.release()
    expect(idleAttach.detachedCount()).toBe(0)

    // Start holding s-flight so its attach is in flight when clear() runs.
    const holdingSecond = pool.hold("dev-a", "s-flight")

    // Clear the pool with detach=true (as port.close() does on a borrowed connection that stays open).
    pool.clear(true)
    expect(idleAttach.detachedCount()).toBe(1)

    // Finish the in-flight attach and release it; it must detach rather than leak pinned.
    releaseSecondOpen?.()
    const second = await holdingSecond
    second.release()
    expect(inFlightAttach.detachedCount()).toBe(1)
  })

  test("listingConnections removes its abort listener once the owned connection closes", async () => {
    const svc = fakeService(async () => fakeAttach().attached)
    const ac = new AbortController()
    let added = 0
    let removed = 0
    const origAdd = ac.signal.addEventListener.bind(ac.signal)
    const origRemove = ac.signal.removeEventListener.bind(ac.signal)
    ac.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
      added += 1
      return origAdd(...args)
    }) as typeof origAdd
    ac.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
      removed += 1
      return origRemove(...args)
    }) as typeof origRemove

    const connect = listingConnections(async () => ({ conn: svc.conn, owned: true }))
    await connect(ac.signal)
    expect(added).toBe(1)
    expect(removed).toBe(0)

    svc.fireClosed()
    await svc.conn.closed
    await Promise.resolve()
    expect(removed).toBe(1)
  })

  test("a prior connection's late close event never invalidates a newer connection or its attach pool", async () => {
    const attach1 = fakeAttach()
    const attach2 = fakeAttach()
    const svc1 = fakeService(async () => attach1.attached)
    const svc2 = fakeService(async () => attach2.attached)
    let dials = 0
    const port = createDeviceServiceSessions({
      version: "0.0.0-test",
      connect: async () => {
        dials += 1
        return { conn: dials === 1 ? svc1.conn : svc2.conn, owned: false }
      },
      attachIdleMs: 60_000,
    })

    // Establish connection 1 and attach a session on it.
    expect(await port.sessionCommand("dev-a", "s1", { type: "get_state" })).toMatchObject({ kind: "ok" })
    expect(dials).toBe(1)

    // Close the port (borrowed conn stays open for now; svc1.closed has NOT fired yet).
    await port.close?.()
    expect(attach1.detachedCount()).toBe(1)

    // Re-open connection 2 and establish a pooled attach on connection 2.
    expect(await port.sessionCommand("dev-a", "s2", { type: "get_state" })).toMatchObject({ kind: "ok" })
    expect(dials).toBe(2)

    // Now the stale connection 1 finishes closing; it must NOT tear down connection 2 or its pool.
    svc1.fireClosed()
    await svc1.conn.closed
    await Promise.resolve()

    expect(attach2.detachedCount()).toBe(0)
    // Next call must reuse connection 2 without redialing.
    expect(await port.sessionCommand("dev-a", "s2", { type: "get_state" })).toMatchObject({ kind: "ok" })
    expect(dials).toBe(2)

    await port.close?.()
    expect(attach2.detachedCount()).toBe(1)
  })
})
