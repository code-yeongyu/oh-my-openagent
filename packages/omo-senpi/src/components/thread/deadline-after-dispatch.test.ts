import { expect, test, mock, spyOn } from "bun:test"
import { assembleThreadFacade } from "../omo-sdk/thread-assembly"
import { createGatewayHarness } from "./gateway/testing/harness"
import { fakeClock } from "../remote/testing/fake-service"
import type { ThreadHost, ThreadHostSession } from "./tools/ports"

test("a create that passes its deadline after its one open stays uncertain until the late receipt settles; replay never opens twice", async () => {
  const h = createGatewayHarness(),
    clock = fakeClock(),
    actor = { sessionId: "route", durableSessionId: "sender", cwd: h.agentDir }
  const started = Promise.withResolvers<void>(),
    ack = Promise.withResolvers<void>(),
    settled = Promise.withResolvers<void>()
  const created: ThreadHostSession = {
    sessionId: "new-route",
    durableSessionId: "new-durable",
    cwd: h.agentDir,
    name: "new",
  }
  const sessions: ThreadHostSession[] = [actor]
  const open = mock(async () => {
    sessions.push(created)
    started.resolve()
    await ack.promise
    return created
  })
  const unused = async (): Promise<never> => {
    throw Error("unexpected host operation")
  }
  const host: ThreadHost = {
    socket: "test",
    listSessions: async () => sessions,
    openSession: open,
    getMessages: unused,
    getState: unused,
    prompt: unused,
    interrupt: unused,
    setSessionName: async () => {},
    setModel: unused,
    getAvailableModels: unused,
    setThinkingLevel: unused,
    getAvailableThinkingLevels: unused,
  }
  const store = h.store()
  const finish = store.toolReceiptSettle.bind(store)
  const watch = spyOn(store, "toolReceiptSettle").mockImplementation(async (r) => {
    const value = await finish(r)
    settled.resolve()
    return value
  })
  const root = assembleThreadFacade({
    principal: { kind: "session", session_id: "sender" },
    cwd: h.agentDir,
    agentDir: h.agentDir,
    ports: { host, store, remoteTimers: clock },
  }).root
  try {
    const req = { name: "new", idempotency_key: "same" }
    const pending = root.threads.create({ ...req, timeout: 11 })
    await Promise.race([
      started.promise,
      pending.then((r) => {
        throw Error("create returned before its one open: " + JSON.stringify(r))
      }),
    ])
    clock.advance(11)
    expect(await pending).toMatchObject({ kind: "error", error: { code: "idempotency_uncertain" } })
    expect(open).toHaveBeenCalledTimes(1)
    ack.resolve()
    await settled.promise
    expect(await root.threads.create({ ...req, deadline_ms: 22 })).toMatchObject({ kind: "ok" })
    expect(open).toHaveBeenCalledTimes(1)
  } finally {
    ack.resolve()
    watch.mockRestore()
    await root.dispose()
    await h.dispose()
  }
})
