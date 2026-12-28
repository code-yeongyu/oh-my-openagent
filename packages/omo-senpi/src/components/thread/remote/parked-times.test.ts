import { expect, test } from "bun:test"
import { B_ROW, createRemoteThreadFixture } from "../thread-remote-fixture"
import { listAcross } from "./cross-device"
import type { RemoteThreadSurface } from "./ports"
import { createEndpointLister } from "../live-surface-listing"
import { createSurfaceDialer } from "../live-surface-dial"
import { parkedTimes } from "./parked-times"

test("a single device can return its parked times while three sibling engines stall (#16767)", async () => {
  const fixture = createRemoteThreadFixture()
  const durableSessionId = "01234567-89ab-8def-8abc-0123456789ab"
  const row = { ...B_ROW, durable_id: durableSessionId, state: "ended", source: "live" as const }
  const { remote } = fixture.account({ rows: [row] })
  const createdAt = "2026-12-05T12:00:00.000Z"
  const updatedAt = "2026-12-06T13:00:00.000Z"
  const parked = { durableSessionId, dormant: true, createdAt, updatedAt }
  const stalled = Promise.withResolvers<{ kind: "refused"; reason: string }>()
  const readers = new Set<string>()
  try {
    const result = await parkedTimes(
      {
        ...remote.sessions,
        endpointKeys: async () => ({ keys: ["first", "second", "third", "owner", "extra"] }),
        endpointCommand: async (_device, _rpc, options) => {
          const key = options?.endpoint ?? ""
          readers.add(key)
          if (key !== "owner") return stalled.promise
          return { kind: "ok", response: { data: { sessions: [parked] } } }
        },
      },
      [row],
    )
    expect(result).toMatchObject([{ created_ms: Date.parse(createdAt), updated_ms: Date.parse(updatedAt) }])
    expect(readers).toEqual(new Set(["first", "second", "third", "owner"]))
  } finally {
    stalled.resolve({ kind: "refused", reason: "closed" })
    await fixture.cleanup()
  }
})

test("an opaque durable ID keeps the original creation and file times after rehost (#16767)", async () => {
  const fixture = createRemoteThreadFixture()
  const createdAt = "2026-12-05T12:00:00.000Z"
  const updatedAt = "2026-12-06T13:00:00.000Z"
  const durableSessionId = "01234567-89ab-8def-8abc-0123456789ab"
  const row = { ...B_ROW, durable_id: durableSessionId, state: "ended", source: "live" as const }
  const { remote } = fixture.account({ rows: [row] })
  const parked = { durableSessionId, dormant: true, createdAt, updatedAt }
  const surface: RemoteThreadSurface = {
    ...remote,
    sessions: {
      ...remote.sessions,
      endpointKeys: async () => ({ keys: ["host"] }),
      endpointCommand: async () => ({ kind: "ok", response: { data: { sessions: [parked] } } }),
    },
  }
  try {
    const result = await listAcross(surface, { kind: "ok", threads: [], scope: "all" }, true)
    expect(result).toMatchObject({
      threads: [{ thread: durableSessionId, state: "inactive", created_at: createdAt, updated_at: updatedAt }],
    })
  } finally {
    await fixture.cleanup()
  }
})

test("the local listing keeps a parked file resumable without publishing a live route", async () => {
  const dialer = createSurfaceDialer({
    connect: () => {
      throw new Error("unexpected connection")
    },
    legacy: "/host",
    env: {},
    exists: () => true,
    platform: "linux",
    readSecret: () => new Uint8Array(),
    keyRoot: undefined,
  })
  const parked = {
    dormant: true,
    durableSessionId: "id",
    sessionId: "rpc-1",
    status: "open",
    cwd: "/work",
    sessionPath: "/work/example.jsonl",
    createdAt: "2026-12-05T12:00:00.000Z",
    updatedAt: "2026-12-06T13:00:00.000Z",
  }
  const { listView } = createEndpointLister(
    { ...dialer, callFrame: async () => ({ success: true, data: { sessions: [parked] } }) },
    async () => [{ socket: "/host", kind: "rpc_host", paths: [], claimDirs: [], verdict: {} }],
    { now: Date.now, readSecret: () => new Uint8Array(), reportTuiFailure: () => {} },
  )
  const view = await listView()
  expect(view.sessions).toEqual([])
  expect(view.disk).toMatchObject([{ durable_id: "id", created_at: parked.createdAt, updated_at: parked.updatedAt }])
})
