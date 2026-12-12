import { type ComputerSession, type HelperResult, openSession } from "@oh-my-opencode/omo-computer-sdk"
import { describe, expect, test } from "vitest"

import { createComputerActionsTool, createComputerTool } from "../src/index.ts"

type Request = { id: number; method: string; params: Record<string, unknown> }

const REPORT = {
  disposition: { delivery: "delivered_unverified", retry: "unsafe" },
  effect: "unverifiable",
  route: "background_window",
  evidence: [],
  observation: { untrusted: "" },
  auditIds: ["A1"],
}

async function fakeSession(answer: (request: Request) => { result?: unknown; error?: unknown }) {
  const requests: Request[] = []
  let listener: ((line: string) => void) | undefined
  const session = await openSession({
    transport: {
      onLine: (next) => {
        listener = next
      },
      close: () => {},
      send: (line) => {
        const request: Request = JSON.parse(line)
        requests.push(request)
        const handshake = /^(engine\.hello|session\.open|stopPath\.)/.test(request.method)
        const reply = handshake
          ? { result: request.method === "engine.hello" ? { abi: "omo-computer/1" } : {} }
          : answer(request)
        queueMicrotask(() => listener?.(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...reply })))
      },
    },
  })
  let closed = 0
  const source = {
    session: async (): Promise<ComputerSession> => session,
    close: () => {
      closed += 1
    },
  }
  const helpers = () => requests.filter((request) => !/^(engine|session|stopPath)\./.test(request.method))
  return { source, helpers, closed: () => closed }
}

describe("the computer tool", () => {
  test("call runs the chain and returns value, report and audit ids tagged with the tool call id", async () => {
    const fake = await fakeSession((request) => ({ result: request.method === "windows" ? [{ id: "101" }] : REPORT }))
    const tool = createComputerTool(fake.source)

    const result = await tool.execute("call-1", {
      action: "call",
      chain: [
        { method: "windows", args: [{ app: "Code" }] },
        { method: "click", args: [{ x: 1, y: 2 }] },
      ],
    })

    expect(result.isError).toBeUndefined()
    expect(result.details).toEqual({ value: null, report: REPORT, auditIds: ["A1"] })
    expect(fake.helpers().at(-1)?.params).toEqual({ target: "101", x: 1, y: 2, callId: "call-1" })
  })

  test("run and its code are refused as unknown, and nothing reaches the engine", async () => {
    const fake = await fakeSession(() => ({ result: null }))
    const tool = createComputerTool(fake.source)

    const run = await tool.execute("c", { action: "run" })
    const code = await tool.execute("c", { action: "call", chain: [{ method: "windows" }], code: "return 1" })

    expect(run).toMatchObject({ isError: true, details: { code: "invalid_arguments" } })
    expect(code).toMatchObject({ isError: true, details: { code: "invalid_arguments" } })
    expect(fake.helpers()).toEqual([])
  })

  test("an engine refusal comes back as an error result carrying its code and data", async () => {
    const data = { code: "InvalidCoordinateFrame", disposition: { delivery: "not_delivered", retry: "safe" } }
    const fake = await fakeSession(() => ({ error: { code: -32007, message: "stale", data } }))

    const result = await createComputerTool(fake.source).execute("c", {
      action: "call",
      chain: [{ method: "click", args: [{ target: "101", x: 1, y: 1 }] }],
    })

    expect(result).toMatchObject({ isError: true, details: { code: "InvalidCoordinateFrame", data } })
  })

  test("close ends the session", async () => {
    const fake = await fakeSession(() => ({ result: null }))
    await createComputerTool(fake.source).execute("c", { action: "close" })
    expect(fake.closed()).toBe(1)
  })
})

describe("the computer_actions tool", () => {
  test("a batch runs as data steps on the target and stops at the first failed action", async () => {
    const data = { code: "TargetNotFound" }
    const fake = await fakeSession((request) =>
      request.method === "type" ? { error: { code: -32001, message: "gone", data } } : { result: REPORT },
    )
    const tool = createComputerActionsTool(fake.source, "display:1")

    const result = await tool.execute("c", {
      action: "batch",
      actions: [
        { action: "double_click", x: 5, y: 6 },
        { action: "drag", x: 1, y: 2, to_x: 3, to_y: 4 },
        { action: "keypress", keys: ["ctrl", "s"] },
        { action: "type", text: "hi" },
        { action: "scroll", x: 1, y: 1, scroll_y: 40 },
      ],
    })

    expect(result).toMatchObject({ isError: true, details: { code: "TargetNotFound", data } })
    expect(fake.helpers().map(({ method, params }) => [method, params])).toEqual([
      ["click", { target: "display:1", x: 5, y: 6, count: 2, callId: "c" }],
      ["drag", { target: "display:1", from: { x: 1, y: 2 }, to: { x: 3, y: 4 }, callId: "c" }],
      ["press", { target: "display:1", chord: "ctrl+s", callId: "c" }],
      ["type", { target: "display:1", text: "hi", callId: "c" }],
    ])
  })

  test("an action missing a required field is refused before any step runs", async () => {
    const fake = await fakeSession(() => ({ result: REPORT }))

    const result = await createComputerActionsTool(fake.source).execute("c", {
      action: "batch",
      actions: [
        { action: "click", x: 1, y: 1 },
        { action: "drag", x: 1, y: 1 },
      ],
    })

    expect(result).toMatchObject({ isError: true, details: { code: "invalid_arguments" } })
    expect(fake.helpers()).toEqual([])
  })

  test("include_screenshot appends a capture whose frame becomes an image part", async () => {
    const frame = { mode: "inline-png", data: "QUJD", mimeType: "image/png" }
    const fake = await fakeSession((request) => ({ result: request.method === "capture" ? frame : REPORT }))

    const result = await createComputerActionsTool(fake.source).execute("c", {
      action: "click",
      x: 1,
      y: 1,
      include_screenshot: true,
    })

    expect(result.content[0]).toEqual({ type: "image", data: "QUJD", mimeType: "image/png" })
    expect(fake.helpers().map(({ method }) => method)).toEqual(["click", "capture"])
  })
})

export type { HelperResult }
