import { afterEach, describe, expect, test } from "vitest"

import { computerPreludeAssets } from "../src/index.ts"

type ToolResult = { text?: string; details?: unknown; hasError?: boolean }
type Computer = Record<string, any>

const calls: unknown[] = []

function load(answer: (args: unknown) => ToolResult): Computer {
  calls.length = 0
  Reflect.set(globalThis, "tool", {
    computer: async (args: unknown) => {
      calls.push(args)
      return answer(args)
    },
  })
  new Function(computerPreludeAssets.js)()
  return Reflect.get(globalThis, "computer")
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, "tool")
  Reflect.deleteProperty(globalThis, "computer")
})

const DETAILS = { value: null, report: { effect: "unverifiable" }, auditIds: ["A1"] }

describe("the JS computer global", () => {
  test("a helper is one tool.computer call and returns value, report and audit ids", async () => {
    const computer = load(() => ({ details: DETAILS }))

    const result = await computer.click({ target: "101", x: 1, y: 2 })

    expect(result).toEqual(DETAILS)
    expect(calls).toEqual([{ action: "call", chain: [{ method: "click", args: [{ target: "101", x: 1, y: 2 }] }] }])
  })

  test("dotted helpers nest and a window handle chains windows then the helper", async () => {
    const computer = load(() => ({ details: DETAILS }))

    await computer.clipboard.read()
    await computer.window({ app: "Code" }).click({ x: 3, y: 4 })
    await computer.window({ app: "Code" }).raise()

    expect(calls).toEqual([
      { action: "call", chain: [{ method: "clipboard.read", args: [{}] }] },
      {
        action: "call",
        chain: [
          { method: "windows", args: [{ app: "Code" }] },
          { method: "click", args: [{ x: 3, y: 4 }] },
        ],
      },
      {
        action: "call",
        chain: [
          { method: "windows", args: [{ app: "Code" }] },
          { method: "window.raise", args: [{}] },
        ],
      },
    ])
  })

  test("a failed call throws with its code, data and report so model code can branch", async () => {
    const data = { disposition: { delivery: "not_delivered", retry: "safe" } }
    const computer = load(() => ({
      hasError: true,
      details: { code: "InvalidCoordinateFrame", message: "stale frame", data, report: null },
    }))

    const failure = await computer.click({ x: 1, y: 1 }).catch((error: unknown) => error)

    expect(failure).toMatchObject({ message: "stale frame", code: "InvalidCoordinateFrame", data })
  })

  test("the global has no code-execution helper", () => {
    const computer = load(() => ({ details: DETAILS }))
    expect(computer["run"]).toBeUndefined()
  })
})
