import { describe, expect, test } from "vitest"

import { ComputerRefusal, ComputerStepError, openSession } from "../src/index.ts"
import { engine, ScriptedTransport } from "./scripted-transport.ts"

const REPORT = {
  disposition: { delivery: "delivered_unverified", retry: "unsafe" },
  effect: "unverifiable",
  route: "background_window",
  evidence: [],
  observation: { untrusted: "" },
  auditIds: ["A1"],
}

describe("a helper call", () => {
  test("an exec helper returns its report and audit ids and is tagged with the tool call id", async () => {
    // given an engine that answers a click with an action report
    const transport = new ScriptedTransport(engine(() => ({ result: REPORT })))
    const session = await openSession({ transport })

    // when the model clicks from one tool call
    const result = await session.call("click", { target: "101", x: 1, y: 2 }, { callId: "call-7" })

    // then the result carries the report and its audit ids, and the engine saw the call id
    expect(result).toEqual({ method: "click", value: null, report: REPORT, auditIds: ["A1"] })
    expect(transport.requests.at(-1)?.params).toEqual({ target: "101", x: 1, y: 2, callId: "call-7" })
  })

  test("an exec helper whose params carry no callId is sent without one, which the engine would refuse", async () => {
    const transport = new ScriptedTransport(engine(() => ({ result: REPORT })))
    const session = await openSession({ transport })

    await session.call("typeText", { target: "101", text: "hi" }, { callId: "call-7" })

    expect(transport.requests.at(-1)?.params).toEqual({ target: "101", text: "hi" })
  })

  test("a read helper returns its value with no report", async () => {
    const transport = new ScriptedTransport(engine(() => ({ result: [{ id: "101" }] })))
    const session = await openSession({ transport })

    const result = await session.call("windows", {}, { callId: "c" })

    expect(result).toEqual({ method: "windows", value: [{ id: "101" }], report: null, auditIds: [] })
    expect(transport.requests.at(-1)?.params).toEqual({})
  })

  test("an engine refusal raises a step error with its disposition and no engine retry", async () => {
    const data = { code: "InvalidCoordinateFrame", disposition: { delivery: "not_delivered", retry: "safe" } }
    const transport = new ScriptedTransport(engine(() => ({ error: { code: -32007, message: "stale", data } })))
    const session = await openSession({ transport })

    const failure = await session.call("click", { target: "101" }, { callId: "c" }).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(ComputerStepError)
    expect(failure).toMatchObject({ method: "click", code: "InvalidCoordinateFrame", data })
    expect(transport.requests.filter((request) => request.method === "click")).toHaveLength(1)
  })
})

describe("boundary limits", () => {
  test("arguments over the byte cap are refused before anything reaches the engine", async () => {
    const transport = new ScriptedTransport(engine(() => ({ result: REPORT })))
    const session = await openSession({ transport, limits: { argBytes: 64 } })
    const sent = transport.requests.length

    const failure = await session
      .call("type", { text: "x".repeat(100) }, { callId: "c" })
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(ComputerRefusal)
    expect(failure).toMatchObject({ reason: "arg_bytes" })
    expect(transport.requests).toHaveLength(sent)
  })

  test("a reply over the byte cap is refused instead of returned", async () => {
    const transport = new ScriptedTransport(engine(() => ({ result: "y".repeat(200) })))
    const session = await openSession({ transport, limits: { replyBytes: 64 } })

    const failure = await session.call("clipboard.read", {}, { callId: "c" }).catch((error: unknown) => error)

    expect(failure).toMatchObject({ reason: "reply_bytes" })
  })

  test("the per-session call budget refuses the call past it with a typed refusal", async () => {
    const transport = new ScriptedTransport(engine(() => ({ result: [] })))
    const session = await openSession({ transport, limits: { calls: 2 } })

    await session.call("windows", {}, { callId: "a" })
    await session.call("windows", {}, { callId: "b" })
    const failure = await session.call("windows", {}, { callId: "c" }).catch((error: unknown) => error)

    expect(failure).toMatchObject({ reason: "call_budget" })
    expect(transport.requests.filter((request) => request.method === "windows")).toHaveLength(2)
  })

  test("host-only and unknown methods never reach the engine", async () => {
    const transport = new ScriptedTransport(engine(() => ({ result: null })))
    const session = await openSession({ transport })
    const sent = transport.requests.length

    await expect(session.call("control.grant", {}, { callId: "c" })).rejects.toMatchObject({ reason: "host_only" })
    await expect(session.call("eval", {}, { callId: "c" })).rejects.toMatchObject({ reason: "unknown_method" })
    expect(transport.requests).toHaveLength(sent)
  })
})

test("the handshake refuses an engine of another ABI major", async () => {
  const transport = new ScriptedTransport((request) =>
    request.method === "engine.hello" ? { result: { abi: "omo-computer/2" } } : { result: null },
  )

  await expect(openSession({ transport })).rejects.toMatchObject({ reason: "abi_mismatch" })
  expect(transport.closed).toBe(true)
})
