import { describe, expect, test } from "bun:test"
import { createRelaySessionHost } from "../control/relay-session-host"
import { withClosedRows } from "./closed-rows"
import type { RemoteLocateOutcome, RemoteSessionRow, RemoteThreadSurface } from "./ports"

const THREAD_ID = "0195f0c2-1a2b-7c3d-8e4f-00000000b181"

function sessionRow(overrides: Partial<RemoteSessionRow> = {}): RemoteSessionRow {
  return {
    device: "dev-c",
    session_id: "old-key",
    durable_id: THREAD_ID,
    title: "reopen test",
    project: "repo",
    path: "/repo",
    state: "idle",
    updated_ms: 1_000,
    ...overrides,
  }
}

function remoteStub(options: {
  readonly locate?: (device: string, engineId: string, knownKey?: string) => Promise<RemoteLocateOutcome>
  readonly rows?: () => readonly RemoteSessionRow[]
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
      sessions: async () => [...(options.rows?.() ?? [])],
      listing: async () => ({ rows: [...(options.rows?.() ?? [])], incomplete: [] }),
      endpointCommand: async (_device, rpc) => {
        if (rpc["type"] === "open_session")
          return {
            kind: "ok",
            response: {
              success: true,
              data: {
                sessionId: "route-new",
                state: { durableSessionId: THREAD_ID, sessionId: THREAD_ID, cwd: "/repo" },
              },
            },
          }
        return { kind: "refused", reason: "unsupported" }
      },
      sessionCommand: async () => ({ kind: "ok", response: { success: true, data: {} } }),
      read: async () => ({ kind: "ok", response: { entries: [] } }),
      watch: async () => ({ kind: "refused", reason: "unsupported" }),
      locate: options.locate ?? (async () => ({ kind: "ok", sessionId: "new-key" })),
      close: async () => {},
    },
  }
}

describe("#14181 L1/L2: relay reopen locate failure details and capability gap", () => {
  test("#given open_session succeeded on the far device #when locate fails with session_not_found #then refusal names the retained session and does not tell the caller to open it again", async () => {
    const listed = sessionRow({ state: "ended" })
    const remote = remoteStub({
      locate: async () => ({ kind: "refused", reason: "session_not_found" }),
    })

    const outcome = await createRelaySessionHost(remote, "dev-c", listed).open({
      sessionPath: "/repo/.senpi/session.jsonl",
      cwd: "/repo",
    })

    expect(outcome.kind).toBe("error")
    if (outcome.kind !== "error") return
    expect(outcome.error.code).toBe("not_resumable")
    expect(outcome.error.details).toMatchObject({
      device: "dev-c",
      thread: THREAD_ID,
      retained: true,
      reason: "session_not_found",
    })
    expect(outcome.error.message).toContain(THREAD_ID)
    expect(outcome.error.message).toContain("hold")
    expect(outcome.error.next_action).not.toContain("then open the thread")
  })

  test.each(["unsupported", "unknown_type", "unknown_method", "not_supported"])(
    "#given the device service lacks locate (%s) #when reopen locates the opened session #then refusal is unsupported naming the version gap and retained session",
    async (reason) => {
      const listed = sessionRow({ state: "ended" })
      const remote = remoteStub({
        locate: async () => ({ kind: "refused", reason }),
      })

      const outcome = await createRelaySessionHost(remote, "dev-c", listed).open({
        sessionPath: "/repo/.senpi/session.jsonl",
        cwd: "/repo",
      })

      expect(outcome.kind).toBe("error")
      if (outcome.kind !== "error") return
      expect(outcome.error.code).toBe("unsupported")
      expect(outcome.error.details).toMatchObject({
        device: "dev-c",
        thread: THREAD_ID,
        retained: true,
        reason,
        remedy: "update_omo",
      })
      expect(outcome.error.next_action).toContain("Update omo")
      expect(outcome.error.next_action).not.toContain("then open the thread")
    },
  )

  test("#given this device is not signed in #when reopen locate fails with sign_in_required #then refusal is device_unavailable instead of not_resumable or unsupported", async () => {
    const listed = sessionRow({ state: "ended" })
    const remote = remoteStub({
      locate: async () => ({ kind: "refused", reason: "sign_in_required" }),
    })

    const outcome = await createRelaySessionHost(remote, "dev-c", listed).open({
      sessionPath: "/repo/.senpi/session.jsonl",
      cwd: "/repo",
    })

    expect(outcome.kind).toBe("error")
    if (outcome.kind !== "error") return
    expect(outcome.error.code).toBe("device_unavailable")
    expect(outcome.error.details).toMatchObject({ device: "dev-c", reason: "sign_in_required" })
  })
})

describe("#14181 L3: closed-rows marks are bounded by age and count", () => {
  test("#given a closed mark for a row absent from listings #when time passes beyond maxAgeMs #then the stale mark expires and is dropped", async () => {
    let clock = 10_000
    const staleRow = sessionRow({ durable_id: "dur-absent", session_id: "key-absent", state: "idle", updated_ms: 500 })
    let visible: RemoteSessionRow[] = []
    const base = remoteStub({ rows: () => visible })
    const wrapped = withClosedRows(base, { now: () => clock, maxAgeMs: 60_000, maxMarks: 10 })

    wrapped.sessions.closed?.(staleRow, "/repo/absent.jsonl", 500)
    // Still active while within TTL
    visible = [staleRow]
    expect((await wrapped.sessions.sessions())[0]?.state).toBe("ended")

    // Absent from listings while clock advances past maxAgeMs
    visible = []
    clock += 60_001
    await wrapped.sessions.sessions()

    // Even if an old cached row later appears, the expired mark has been dropped
    visible = [staleRow]
    expect((await wrapped.sessions.sessions())[0]?.state).toBe("idle")
  })

  test("#given more distinct closed rows than maxMarks #when none reappears in listings #then the oldest marks are evicted to keep memory bounded", async () => {
    let clock = 10_000
    const rows = Array.from({ length: 6 }, (_, index) =>
      sessionRow({
        durable_id: `dur-${index}`,
        session_id: `key-${index}`,
        state: "idle",
        updated_ms: 500,
      }),
    )
    const base = remoteStub({ rows: () => rows })
    const wrapped = withClosedRows(base, { now: () => clock, maxAgeMs: 60_000, maxMarks: 3 })

    for (const entry of rows) {
      clock += 10
      wrapped.sessions.closed?.(entry, `/repo/${entry.durable_id}.jsonl`, 500)
    }

    const listed = await wrapped.sessions.sessions()
    // Oldest 3 marks (dur-0..2) evicted; newest 3 marks (dur-3..5) still held
    expect(listed.map((entry) => entry.state)).toEqual(["idle", "idle", "idle", "ended", "ended", "ended"])
  })

  test("#given default withClosedRows called twice on one port #then it still preserves shared port identity", () => {
    const base = remoteStub({})
    expect(withClosedRows(base).sessions).toBe(withClosedRows(base).sessions)
  })
})
