import { afterEach, describe, expect, jest, test } from "bun:test"
import { type DeviceService, LocalApiError } from "@oh-my-opencode/device-service-core"
import { TOOL_CALL_BUDGET_MS, withCallDeadline } from "../call-budget/call-deadline"
import type { RemoteListing } from "./remote/ports"
import { closingPorts } from "./remote/testing/closing-ports"
import { createSessionExecution } from "./sdk-core/session/execution"
import { B_ROW, createRemoteThreadFixture } from "./thread-remote-fixture"
import type { ThreadHostSession } from "./tools"

const flushMicrotasks = async (turns = 12): Promise<void> => {
  for (let i = 0; i < turns; i++) await Promise.resolve()
}

const sessionsPort = closingPorts()
const fixture = createRemoteThreadFixture()

afterEach(async () => {
  jest.useRealTimers()
  await fixture.cleanup()
})

describe("#13427 bounded deadlines for remote listing and thread_send execution", () => {
  test("#given a device-service listing round hangs forever #when called inside a call budget #then port.listing rejects with request_timeout within the budget", async () => {
    const service = {
      serviceVersion: "1.4.0",
      carriesWakeMark: true,
      takesSingleLocate: true,
      closed: new Promise(() => {}),
      sessions: () => new Promise<never>(() => {}),
      close: () => {},
    } as unknown as DeviceService
    const port = sessionsPort({
      version: "5.1.99",
      connect: async () => ({ conn: service, owned: true }),
    })

    const listing = port.listing
    if (listing === undefined) throw new Error("expected port.listing to be defined")
    const started = performance.now()
    let caught: unknown
    try {
      await withCallDeadline(Date.now() + 40, () => listing())
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(LocalApiError)
    expect((caught as LocalApiError).code).toBe("request_timeout")
    expect(performance.now() - started).toBeLessThan(1_000)
  })

  test("#given a remote thread_send hangs indefinitely during resolution with no caller AbortSignal #when executed #then it settles with a typed timeout error bounded by TOOL_CALL_BUDGET_MS", async () => {
    jest.useFakeTimers()
    const account = fixture.account({ wakeFeature: true })
    let onListing: () => void = () => {}
    const listingStarted = new Promise<void>((resolve) => {
      onListing = resolve
    })
    const hungRemote = {
      ...account.remote,
      sessions: {
        ...account.remote.sessions,
        listing: () => {
          onListing()
          return new Promise<never>(() => {})
        },
      },
    }
    const { run } = fixture.surface(hungRemote)
    const pending = run("thread_send", {
      thread: "0195f0c2-1a2b-7c3d-8e4f-00000000d404",
      message: "ping",
      all_scope: true,
    })

    await listingStarted
    jest.advanceTimersByTime(TOOL_CALL_BUDGET_MS + 1_000)
    const result = await pending
    expect(result).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable", details: { reason: "call_budget_exceeded", effect: "none" } },
    })
  })

  test("#given remote listing resolves AFTER the call budget expires #when thread_send settles with effect none #then no remote mutation is dispatched", async () => {
    jest.useFakeTimers()
    const account = fixture.account({ wakeFeature: true })
    let onListing: () => void = () => {}
    const listingStarted = new Promise<void>((resolve) => {
      onListing = resolve
    })
    let resolveListing: (listing: RemoteListing) => void = () => {}
    const lateListing = new Promise<RemoteListing>((resolve) => {
      resolveListing = resolve
    })
    const delayedRemote = {
      ...account.remote,
      sessions: {
        ...account.remote.sessions,
        listing: () => {
          onListing()
          return lateListing
        },
      },
    }
    const { run } = fixture.surface(delayedRemote)
    const pending = run("thread_send", {
      thread: B_ROW.durable_id,
      message: "ping",
      all_scope: true,
    })

    await listingStarted
    jest.advanceTimersByTime(TOOL_CALL_BUDGET_MS + 1_000)
    const result = await pending
    expect(result).toMatchObject({
      kind: "error",
      error: { code: "device_unavailable", details: { reason: "call_budget_exceeded", effect: "none" } },
    })

    resolveListing({ rows: [B_ROW], incomplete: [] })
    await flushMicrotasks()
    expect(account.sent).toEqual([])
  })

  test("#given pre-dispatch host listing resolves AFTER the call budget expires #when execute runs #then sideEffect is never called", async () => {
    jest.useFakeTimers()
    const account = fixture.account({ wakeFeature: true })
    const surface = fixture.surface(account.remote)
    let onListSessions: () => void = () => {}
    const listSessionsStarted = new Promise<void>((resolve) => {
      onListSessions = resolve
    })
    let resolveListSessions: (rows: readonly ThreadHostSession[]) => void = () => {}
    const lateListSessions = new Promise<readonly ThreadHostSession[]>((resolve) => {
      resolveListSessions = resolve
    })
    const execution = createSessionExecution({
      ...surface.options,
      host: {
        ...surface.options.host,
        listSessions: () => {
          onListSessions()
          return lateListSessions
        },
      },
    })
    let sideEffectCalls = 0
    try {
      const pending = execution.execute(
        "thread_send",
        "call-late-listing",
        {
          thread: "0195f0c2-1a2b-7c3d-8e4f-00000000d404",
          message: "ping",
          all_scope: true,
        },
        "caller-1",
        async () => {
          sideEffectCalls += 1
          return { kind: "ok", data: { thread_id: "0195f0c2-1a2b-7c3d-8e4f-00000000d404", delivered: true } } as never
        },
      )

      await listSessionsStarted
      jest.advanceTimersByTime(TOOL_CALL_BUDGET_MS + 1_000)
      const result = await pending
      expect(result).toMatchObject({
        kind: "error",
        error: { code: "device_unavailable", details: { reason: "call_budget_exceeded", effect: "none" } },
      })

      resolveListSessions([])
      await flushMicrotasks()
      expect(sideEffectCalls).toBe(0)
    } finally {
      execution.dispose()
    }
  })
})
