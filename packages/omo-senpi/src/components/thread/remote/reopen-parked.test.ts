import { describe, expect, test } from "bun:test"
import { type DeviceService } from "@oh-my-opencode/device-service-core"
import type { RemoteCommandOutcome, RemoteSessionRow, RemoteThreadSurface } from "./ports"
import { reopenParkedRow } from "./reopen-parked"
import { closingPorts } from "./testing/closing-ports"

const sessionsPort = closingPorts()

const THREAD_ID = "0195f0c2-1a2b-7c3d-8e4f-00000000a101"

function row(overrides: Partial<RemoteSessionRow> = {}): RemoteSessionRow {
  return {
    device: "dev-c",
    session_id: "old-key",
    durable_id: THREAD_ID,
    title: "live task",
    project: "repo",
    path: "/repo",
    state: "ended",
    updated_ms: 1_000,
    ...overrides,
  }
}

function remoteStub(options: {
  readonly findOutcome: RemoteCommandOutcome
  readonly openOutcome?: RemoteCommandOutcome
  readonly locate?: (
    device: string,
    engineId: string,
    knownKey?: string,
  ) => Promise<
    { readonly kind: "ok"; readonly sessionId: string } | { readonly kind: "refused"; readonly reason: string }
  >
}): RemoteThreadSurface {
  return {
    client: {
      devices: {
        list: async () => ({
          kind: "ok",
          value: [
            { id: "here", name: "here", online: true, self: true, platform: "linux", kind: "cli" },
            { id: "dev-c", name: "dev-c", online: true, self: false, platform: "linux", kind: "cli" },
          ],
        }),
      },
    } as unknown as RemoteThreadSurface["client"],
    chain: { stamp: (rpc) => rpc },
    sessions: {
      status: async () => ({ state: "connected" }),
      thisDevice: async () => "here",
      devices: async () => [{ device: "dev-c", label: "dev-c", online: true }],
      sessions: async () => [],
      endpointCommand: async (_device, rpc) => {
        if (rpc["type"] === "find_session") return options.findOutcome
        if (rpc["type"] === "open_session") return options.openOutcome ?? { kind: "refused", reason: "unsupported" }
        return { kind: "refused", reason: "unsupported" }
      },
      sessionCommand: async () => ({ kind: "ok", response: { success: true, data: {} } }),
      read: async () => ({ kind: "ok", response: { entries: [] } }),
      watch: async () => ({ kind: "refused", reason: "unsupported" }),
      locate: options.locate ?? (async () => ({ kind: "ok", sessionId: "located-key" })),
      close: async () => {},
    },
  }
}

describe("#16298 locate_failed and reopenParkedRow", () => {
  test("#given a capped solo locate holds the lookup fence closed #when port.locate waits past the fence cap #then it refuses with lookup_fence_timeout instead of generic locate_failed", async () => {
    const service = {
      serviceVersion: "1.4.0",
      carriesWakeMark: true,
      takesSingleLocate: true,
      closed: new Promise(() => {}),
      locate: async (device: string): Promise<{ readonly key: string }> => {
        if (device === "dev-b") return await new Promise<never>(() => {})
        return { key: "key-c" }
      },
      close: () => {},
    } as unknown as DeviceService
    const port = sessionsPort({
      version: "5.1.99",
      connect: async () => ({ conn: service, owned: true }),
      lookupCapMs: 20,
    })

    await port.lookupAlone?.("dev-b", THREAD_ID, 5_000)
    const answer = await port.locate("dev-c", THREAD_ID)
    expect(answer).toEqual({ kind: "refused", reason: "lookup_fence_timeout" })
  })

  test("#given reopenParkedRow opens a parked session on disk #when open already locates its key #then reopenParkedRow passes that knownKey instead of issuing an unkeyed second locate", async () => {
    const locateCalls: Array<{ readonly device: string; readonly engineId: string; readonly knownKey?: string }> = []
    const remote = remoteStub({
      findOutcome: {
        kind: "ok",
        response: {
          success: true,
          data: { found: { open: false, sessionPath: "/repo/session.jsonl", cwd: "/repo" } },
        },
      },
      openOutcome: {
        kind: "ok",
        located: "fresh-key-42",
        response: {
          success: true,
          data: { sessionId: THREAD_ID, state: { sessionId: THREAD_ID, durableSessionId: THREAD_ID } },
        },
      },
      locate: async (device, engineId, knownKey) => {
        locateCalls.push({ device, engineId, knownKey })
        return knownKey !== undefined
          ? { kind: "ok", sessionId: knownKey }
          : { kind: "refused", reason: "lookup_fence_timeout" }
      },
    })

    const reopened = await reopenParkedRow(remote, row())
    expect(reopened).toMatchObject({ row: { device: "dev-c", session_id: "fresh-key-42" } })
    expect(locateCalls.every((call) => call.knownKey === "fresh-key-42")).toBe(true)
  })

  test.each([
    ["route_unlisted", "overloaded"],
    ["host_not_answering", "overloaded"],
    ["lookup_fence_timeout", "device_unavailable"],
    ["request_timeout", "device_unavailable"],
  ] as const)(
    "#given reopenParkedRow sees view === running and locate refuses %s #then it answers retryable %s instead of not_resumable",
    async (reason, expectedCode) => {
      const remote = remoteStub({
        findOutcome: {
          kind: "ok",
          response: { success: true, data: { found: { open: true } } },
        },
        locate: async () => ({ kind: "refused", reason }),
      })

      const reopened = await reopenParkedRow(remote, row())
      expect(reopened).toMatchObject({
        result: { kind: "error", error: { code: expectedCode, details: { device: "dev-c", reason } } },
      })
    },
  )
})

describe("a device with more than one engine", () => {
  const found = (data: Readonly<Record<string, unknown>>): RemoteCommandOutcome => ({
    kind: "ok",
    response: { success: true, data },
  })
  const UNKNOWN = found({ unknown: true })
  const HOLDS = found({ found: { open: true } })
  type Listing = { readonly keys: readonly string[]; readonly primary?: string }
  /** `old` is the engine a command without an endpoint reaches: the primary as this device last knew it. */
  const engines = (
    answers: Readonly<Record<string, RemoteCommandOutcome>>,
    listings: readonly (Listing | "lost")[],
  ): RemoteThreadSurface => {
    const stub = remoteStub({ findOutcome: UNKNOWN })
    let read = 0
    return {
      ...stub,
      sessions: {
        ...stub.sessions,
        endpointKeys: async () => {
          const listing = listings[Math.min(read++, listings.length - 1)]
          if (listing === undefined || listing === "lost") throw new Error("lost")
          return listing
        },
        endpointCommand: async (_device, rpc, options) =>
          (rpc["type"] === "find_session" ? answers[options?.endpoint ?? "old"] : undefined) ?? UNKNOWN,
      },
    }
  }
  const both = { keys: ["old", "second"], primary: "old" }

  test.each([
    ["the second engine holds the session", { second: HOLDS }, [both]],
    ["the holder became the primary since", { second: HOLDS }, [{ keys: ["old", "second"], primary: "second" }]],
    [
      "the holder is listed only after the others were asked",
      { late: HOLDS },
      [both, { keys: ["old", "second", "late"], primary: "old" }],
    ],
    ["the first engine answers nothing and the second holds it", { old: found({}), second: HOLDS }, [both]],
    ["the first engine cannot say and the second holds it", { old: found({ unknown: false }), second: HOLDS }, [both]],
  ])("#given %s #when it is reopened #then it is found", async (_name, answers, listings) => {
    expect(await reopenParkedRow(engines(answers, listings), row())).toMatchObject({
      row: { session_id: "located-key" },
    })
  })

  test.each([
    ["says that it does not know the session", { unknown: true }, "not_found"],
    ["answers nothing", {}, "device_unavailable"],
  ])(
    "#given a device whose other engines cannot be asked #when its only one %s #then %p is %s",
    async (_name, data, code) => {
      expect(await reopenParkedRow(remoteStub({ findOutcome: found(data) }), row())).toMatchObject({
        result: { error: { code } },
      })
    },
  )

  // Engines of one agent dir read the same files, so the first one truthfully calls closed what the second holds.
  test("#given the first engine sees only the file and the second runs the session #when it is reopened #then it is found, and nothing is opened", async () => {
    const surface = engines(
      { old: found({ found: { open: false, sessionPath: "/repo/session.jsonl", cwd: "/repo" } }), second: HOLDS },
      [both],
    )
    const sent: unknown[] = []
    const remote: RemoteThreadSurface = {
      ...surface,
      sessions: {
        ...surface.sessions,
        endpointCommand: async (device, rpc, options) => {
          sent.push(rpc["type"])
          if (rpc["type"] === "open_session") return { kind: "refused", reason: "session_id_in_use" }
          return await surface.sessions.endpointCommand(device, rpc, options)
        },
      },
    }
    expect(await reopenParkedRow(remote, row())).toMatchObject({ row: { session_id: "located-key" } })
    expect(sent).not.toContain("open_session")
  })

  test("#given a device with twenty engines #when a session is looked for #then all are asked before any has answered", async () => {
    const keys = ["old", ...Array.from({ length: 19 }, (_, index) => "engine-" + index)]
    const all = Promise.withResolvers<void>()
    const surface = engines({ old: found({ found: { open: false, sessionPath: "/repo/session.jsonl" } }) }, [
      { keys, primary: "old" },
    ])
    let asked = 0
    const remote: RemoteThreadSurface = {
      ...surface,
      sessions: {
        ...surface.sessions,
        endpointCommand: async (device, rpc, options) => {
          if (options?.endpoint === undefined) return await surface.sessions.endpointCommand(device, rpc, options)
          if (++asked === 19) all.resolve()
          await all.promise
          return options.endpoint === "engine-18" ? HOLDS : UNKNOWN
        },
      },
    }
    expect(await reopenParkedRow(remote, row())).toMatchObject({ row: { session_id: "located-key" } })
  })

  test("#given every engine answers unknown #when it is reopened #then it is not found", async () => {
    expect(await reopenParkedRow(engines({}, [both]), row())).toMatchObject({
      result: { error: { code: "not_found" } },
    })
  })

  test.each([
    ["the second engine does not answer", { second: { kind: "refused", reason: "request_timeout" } }, [both]],
    [
      "the second engine is too old for the lookup",
      { second: { kind: "refused", reason: "method_unclassified" } },
      [both],
    ],
    ["the second engine answers nothing", { second: { kind: "ok", response: { success: true, data: {} } } }, [both]],
    [
      "the second engine does not know whether it holds it",
      { second: { kind: "ok", response: { success: true, data: { unknown: false } } } },
      [both],
    ],
    ["the first engine answers nothing", { old: found({}) }, [both]],
    ["an engine names no file for what it found", { second: found({ found: { open: false } }) }, [both]],
    ["the engines cannot be listed", {}, ["lost"]],
    ["the engines cannot be listed again", {}, [both, "lost"]],
  ] as const)(
    "#given %s #when it is reopened #then the session is not called absent",
    async (_name, answers, listings) => {
      expect(await reopenParkedRow(engines(answers, listings), row())).toMatchObject({
        result: { error: { code: "device_unavailable", details: { reason: "lookup_incomplete" } } },
      })
    },
  )
})

test.each([
  ["another session", { sessionId: "other", state: { sessionId: "other", durableSessionId: "other" } }],
  ["no name", { sessionId: "rpc-7", state: {} }],
])(
  "#given a file whose open answers %s #when a parked session is reopened #then that key is not used",
  async (name, data) => {
    const keys: (string | undefined)[] = []
    const marked: string[] = []
    const stub = remoteStub({
      findOutcome: {
        kind: "ok",
        response: { success: true, data: { found: { open: false, sessionPath: "/repo/session.jsonl", cwd: "/repo" } } },
      },
      openOutcome: { kind: "ok", located: "key-of-the-other", response: { success: true, data } },
      locate: async (_device, engineId, knownKey) => {
        keys.push(knownKey)
        if (knownKey !== undefined) return { kind: "ok", sessionId: knownKey }
        return name === "no name" && engineId === THREAD_ID
          ? { kind: "ok", sessionId: "its-own-key" }
          : { kind: "refused", reason: "session_not_found" }
      },
    })
    const remote = {
      ...stub,
      sessions: { ...stub.sessions, reopened: (_row: RemoteSessionRow, key: string) => void marked.push(key) },
    }
    expect(await reopenParkedRow(remote, row())).toMatchObject(
      name === "no name" ? { row: { session_id: "its-own-key" } } : { result: { kind: "error" } },
    )
    expect(keys).not.toContain("key-of-the-other")
    expect(marked).not.toContain("key-of-the-other")
  },
)
