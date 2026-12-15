import { describe, expect, test } from "bun:test"
import { connectDeviceService, LocalApiError } from "@oh-my-opencode/device-service-core"
import { closingPorts } from "./testing/closing-ports"

// #13873: every port is closed after each test, so no idle detach timer outlives it.
const sessionsPort = closingPorts()

// The adapter over the real SDK: an endpoint command whose endpoint lookup fails sent nothing and is refused (a create
// or fork may be retried); the same timeout after session.command was written may have run and stays uncertain.
function portFor(lookup: "timeout" | "closed" | "answers" | "no_primary" | "empty") {
  const calls = { endpointCommand: 0 }
  const fake = {
    welcome: {
      service_version: lookup === "no_primary" || lookup === "empty" ? "0.1.42" : "0.1.0",
      capabilities: [],
      state: "connected",
    },
    request: async (type: string) => {
      if (type !== "session.endpoints") throw new Error(`unexpected request ${type}`)
      if (lookup === "timeout") throw new LocalApiError("request_timeout", "no answer")
      if (lookup === "closed") throw new LocalApiError("closed", "the connection closed")
      if (lookup === "no_primary") return { endpoints: ["FAKE_endpoint_key_tst2", "FAKE_endpoint_key_tst3"] }
      if (lookup === "empty") return { endpoints: [] }
      return { endpoints: ["FAKE_endpoint_key_tst1"] }
    },
    commandTo: async (_target: unknown, _rpc: unknown, commandId: string) => {
      calls.endpointCommand += 1
      throw new LocalApiError("request_timeout", `command ${commandId} may have been dispatched`, {
        command_id: commandId,
      })
    },
    onEvent: () => () => {},
    close: () => {},
    closed: new Promise<void>(() => {}),
  }
  const port = sessionsPort({
    version: "0.0.0-test",
    connect: () =>
      connectDeviceService({
        version: "0.0.0-test",
        stateDir: "/nonexistent",
        connect: async () => fake as never,
      }).then((conn) => ({ conn, owned: true })),
  })
  return { port, calls }
}

describe("device-service adapter: endpoint lookup failures versus lost replies", () => {
  test("#given a modern device lists no endpoints #when create sends there #then it preserves no_primary_endpoint and sends nothing (#15003)", async () => {
    const { port, calls } = portFor("empty")
    expect(await port.endpointCommand("b", { type: "open_session", cwd: "/p" })).toEqual({
      kind: "refused",
      reason: "no_primary_endpoint",
    })
    expect(calls.endpointCommand).toBe(0)
  })

  test("#given b's endpoint lookup times out #when create sends to b #then nothing was sent and it is refused request_timeout", async () => {
    const { port, calls } = portFor("timeout")
    expect(await port.endpointCommand("b", { type: "open_session", cwd: "/p" })).toEqual({
      kind: "refused",
      reason: "request_timeout",
    })
    expect(calls.endpointCommand).toBe(0)
  })

  test("#given the connection closes during b's endpoint lookup #when fork sends to b #then it is refused closed", async () => {
    const { port, calls } = portFor("closed")
    expect(await port.endpointCommand("b", { type: "fork" })).toEqual({ kind: "refused", reason: "closed" })
    expect(calls.endpointCommand).toBe(0)
  })

  test("#given the lookup answered #when session.command times out after sending #then it stays uncertain reply_lost", async () => {
    const { port, calls } = portFor("answers")
    expect(await port.endpointCommand("b", { type: "open_session", cwd: "/p" })).toEqual({
      kind: "uncertain",
      reason: "reply_lost",
    })
    expect(calls.endpointCommand).toBe(1)
  })

  // #15393: the relay derives the engine-facing sessionId from the route only (decision H1), so an endpoint record that
  // names a session is refused here, before anything is sent, instead of being refused malformed on the way.
  test("#given the lookup answers #when an endpoint command names a session #then nothing is sent and it is refused invalid_record", async () => {
    const { port, calls } = portFor("answers")
    expect(
      await port.endpointCommand("b", { type: "unload_session", sessionId: "rpc-9", force: true, children: "detach" }),
    ).toEqual({ kind: "refused", reason: "invalid_record" })
    expect(calls.endpointCommand).toBe(0)
  })

  test("#given b lists several engine endpoints and names none as its own #when create sends to b #then nothing was sent and it is refused no_primary_endpoint (omo#14195)", async () => {
    const { port, calls } = portFor("no_primary")
    expect(await port.endpointCommand("b", { type: "open_session", cwd: "/p" })).toEqual({
      kind: "refused",
      reason: "no_primary_endpoint",
    })
    expect(calls.endpointCommand).toBe(0)
  })
})
