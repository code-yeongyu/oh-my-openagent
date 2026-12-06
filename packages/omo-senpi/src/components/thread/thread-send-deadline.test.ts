import { afterEach, describe, expect, jest, test } from "bun:test"
import { type DeviceService, LocalApiError } from "@oh-my-opencode/device-service-core"
import { TOOL_CALL_BUDGET_MS, withCallDeadline } from "../call-budget/call-deadline"
import { closingPorts } from "./remote/testing/closing-ports"
import { createRemoteThreadFixture } from "./thread-remote-fixture"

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
      error: { code: "host_unavailable", details: { reason: "call_budget_exceeded", effect: "none" } },
    })
  })
})
