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
