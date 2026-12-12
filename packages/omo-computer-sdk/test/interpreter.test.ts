import { describe, expect, test } from "vitest"

import { openSession, runChain, runSequence } from "../src/index.ts"
import { engine, ScriptedTransport } from "./scripted-transport.ts"

const REPORT = {
  disposition: { delivery: "delivered_unverified", retry: "unsafe" },
  effect: "unverifiable",
  route: "background_window",
  evidence: [],
  observation: { untrusted: "" },
  auditIds: ["A1"],
}

const helperCalls = (transport: ScriptedTransport) =>
  transport.requests.filter((request) => !/^(engine|session|stopPath)\./.test(request.method))

describe("runChain", () => {
  test("the second hop runs on the window the first returns", async () => {
    const transport = new ScriptedTransport(
      engine((request) =>
        request.method === "windows" ? { result: [{ id: "101" }, { id: "102" }] } : { result: REPORT },
      ),
    )
    const session = await openSession({ transport })

    const result = await runChain(
      session,
      [
        { method: "windows", args: [{ app: "Code" }] },
        { method: "click", args: [{ x: 3, y: 4 }] },
      ],
      { callId: "c" },
    )

    expect(result.report).toEqual(REPORT)
    expect(helperCalls(transport).map(({ method, params }) => [method, params])).toEqual([
      ["windows", { app: "Code" }],
      ["click", { target: "101", x: 3, y: 4, callId: "c" }],
    ])
  })

  test("a chain that names a host-only hop is refused before its first hop runs", async () => {
    const transport = new ScriptedTransport(engine(() => ({ result: [] })))
    const session = await openSession({ transport })

    await expect(
      runChain(session, [{ method: "windows" }, { method: "session.close" }], { callId: "c" }),
    ).rejects.toMatchObject({ reason: "host_only" })
    expect(helperCalls(transport)).toEqual([])
  })

  test("a chain longer than one helper and one follow-up is refused", async () => {
    const transport = new ScriptedTransport(engine(() => ({ result: [] })))
    const session = await openSession({ transport })

    await expect(
      runChain(session, [{ method: "windows" }, { method: "windows" }, { method: "windows" }], { callId: "c" }),
    ).rejects.toMatchObject({ reason: "chain_too_long" })
  })

  test("a follow-up on a first hop that returned no window is refused without sending it", async () => {
    const transport = new ScriptedTransport(engine(() => ({ result: [] })))
    const session = await openSession({ transport })

    await expect(
      runChain(session, [{ method: "windows" }, { method: "click", args: [{ x: 1, y: 1 }] }], { callId: "c" }),
    ).rejects.toMatchObject({ reason: "no_target" })
    expect(helperCalls(transport).map(({ method }) => method)).toEqual(["windows"])
  })
})

describe("runSequence", () => {
  test("steps run in order and the sequence stops at the first failed step", async () => {
    const data = { code: "TargetNotFound", disposition: { delivery: "not_delivered", retry: "safe" } }
    const transport = new ScriptedTransport(
      engine((request) =>
        request.method === "type" ? { error: { code: -32001, message: "gone", data } } : { result: REPORT },
      ),
    )
    const session = await openSession({ transport })

    const outcome = await runSequence(
      session,
      [
        { method: "click", args: [{ x: 1, y: 1 }] },
        { method: "type", args: [{ text: "hi" }] },
        { method: "press", args: [{ chord: "enter" }] },
      ],
      { callId: "c" },
    )

    expect(outcome.results.map((result) => result.method)).toEqual(["click"])
    expect(outcome.failure).toMatchObject({ index: 1, method: "type", code: "TargetNotFound" })
    expect(helperCalls(transport).map(({ method }) => method)).toEqual(["click", "type"])
  })

  test("a wait step pauses without reaching the engine", async () => {
    const transport = new ScriptedTransport(engine(() => ({ result: REPORT })))
    const session = await openSession({ transport })
    const waited: number[] = []

    const outcome = await runSequence(session, [{ wait: 0 }, { method: "click", args: [{ x: 1, y: 1 }] }], {
      callId: "c",
      sleep: async (ms) => {
        waited.push(ms)
      },
    })

    expect(waited).toEqual([0])
    expect(outcome.failure).toBeNull()
    expect(helperCalls(transport).map(({ method }) => method)).toEqual(["click"])
  })
})
