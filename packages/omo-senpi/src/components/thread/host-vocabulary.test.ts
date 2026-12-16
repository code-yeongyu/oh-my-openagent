import { normalizeThreadFields } from "./contracts/aliases"
import { expect, test } from "bun:test"
import { Check } from "typebox/value"
import { createThreadTools } from "./tools"
import { createGatewayHarness } from "./gateway/testing/harness"
import type { ThreadHost } from "./tools/ports"
import { assembleThreadFacade } from "../omo-sdk/thread-assembly"
import { fakeClock } from "../remote/testing/fake-service"

function unusedHost(): ThreadHost {
  const unused = async (): Promise<never> => {
    throw Error("unexpected host effect")
  }
  return {
    socket: "unused",
    listSessions: unused,
    openSession: unused,
    getMessages: unused,
    getState: unused,
    prompt: unused,
    interrupt: unused,
    setSessionName: unused,
    setModel: unused,
    getAvailableModels: unused,
    setThinkingLevel: unused,
    getAvailableThinkingLevels: unused,
  }
}

test("registered host schema admits required aliases without admitting missing fields; permission sees the same target", async () => {
  const h = createGatewayHarness(),
    host = h.session("caller"),
    port = unusedHost()
  const surface = {
    host: port,
    store: host.store,
    stateDirectory: h.agentDir,
    callerSessionId: () => "caller",
    callerWorkspaceRoot: () => h.agentDir,
  }
  const tools = createThreadTools(surface)
  const schema = (name: string) => {
    const t = tools.find((x) => x.name === name)
    if (!t) throw Error(name)
    return t
  }
  try {
    const send = schema("thread_send"),
      reasoning = schema("thread_set_reasoning")
    expect(Check(send.parameters, { thread_id: "peer", text: "hi" })).toBe(true)
    for (const missing of [{ text: "hi" }, { thread: "peer" }, {}]) expect(Check(send.parameters, missing)).toBe(false)
    expect(Check(reasoning.parameters, { thread_id: "peer", level: "high" })).toBe(true)
    expect(Check(reasoning.parameters, { thread_id: "peer" })).toBe(false)
    expect(await send.permissionParser?.({ thread_id: "remote/peer", text: "hi" }, h.agentDir)).toEqual(
      await send.permissionParser?.({ thread: "remote/peer", message: "hi" }, h.agentDir),
    )
    expect(await send.permissionParser?.({ thread: "self", thread_id: "remote/peer", text: "hi" }, h.agentDir)).toEqual(
      [{ permission: "thread_send", patterns: ["*"], always: ["*"] }],
    )
    const root = assembleThreadFacade({
      principal: { kind: "session", session_id: "caller" },
      agentDir: h.agentDir,
      cwd: h.agentDir,
      ports: { host: port, store: h.store() },
    }).root
    try {
      for (const field of ["max_bytes", "limit_bytes", "bytes"])
        expect(
          await Reflect.apply(root.threads.read, undefined, [{ thread: "peer", delivery_id: "id", [field]: 128 }]),
        ).toMatchObject({
          kind: "error",
          error: { code: "invalid_arguments", details: { field: "max_bytes", conflicts_with: "delivery_id" } },
        })
      const sparse = { prompt: { message: "x", attachments: [] }, message: { message: "x", attachments: Array(1) } }
      expect(normalizeThreadFields("thread_create", sparse)).toEqual({ alias: "message", field: "prompt" })
      expect(await root.threads.create(sparse)).toMatchObject({ kind: "error", error: { code: "invalid_arguments" } })
      const a = { name: "a", bytes: new Uint8Array([1, 2]) }
      expect(
        await root.threads.create({
          prompt: { message: "x", attachments: [a] },
          message: { attachments: [a], message: "x" },
        }),
      ).toMatchObject({ kind: "error", error: { code: "unsupported" } })
      expect(
        await root.threads.create({
          prompt: { message: "x", attachments: [a] },
          message: { attachments: [{ ...a, bytes: new Uint8Array([1, 3]) }], message: "x" },
        }),
      ).toMatchObject({
        kind: "error",
        error: { code: "invalid_arguments", details: { field: "message", canonical: "prompt" } },
      })
      expect(await root.threads.send({ thread: "self", thread_id: "other", text: "hi" })).toMatchObject({
        kind: "error",
        error: { code: "invalid_arguments", details: { field: "thread_id", canonical: "thread" } },
      })
      expect(await root.threads.setReasoning({ thread_id: "peer", reasoning: "high", level: "low" })).toMatchObject({
        kind: "error",
        error: { code: "invalid_arguments", details: { field: "level", canonical: "reasoning" } },
      })
    } finally {
      await root.dispose()
    }
  } finally {
    await h.dispose()
  }
})

// #16676: exercise the real receipt lookup without charging worker startup to the alias deadline.
test.each(["before", "deadline", "cancelled"] as const)("receipt read with timeout alias: %s", async (when) => {
  const h = createGatewayHarness()
  const clock = fakeClock()
  const caller = new AbortController()
  const store = h.store({
    _test: {
      onWorkerStarted() {
        clock.advance(when === "deadline" ? 600 : 599)
        if (when === "cancelled") caller.abort()
      },
    },
  })
  const { root } = assembleThreadFacade({
    principal: { kind: "session", session_id: "caller" },
    agentDir: h.agentDir,
    cwd: h.agentDir,
    ports: { host: unusedHost(), store, remoteTimers: clock },
  })
  try {
    const result = await root.threads.read(
      { thread_id: "peer", delivery_id: "absent", timeout: 600 },
      when === "cancelled" ? { signal: caller.signal } : undefined,
    )
    if (when === "before") {
      expect(result).toEqual({
        kind: "ok",
        thread: "peer",
        delivery_id: "absent",
        outcome: { kind: "outcome_unavailable" },
      })
    } else {
      expect(result).toMatchObject({ kind: "error", error: { code: when === "deadline" ? "timeout" : "cancelled" } })
    }
  } finally {
    await root.dispose()
    await h.dispose()
  }
})
