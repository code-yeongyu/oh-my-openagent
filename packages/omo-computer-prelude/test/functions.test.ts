import { expect, test } from "vitest"

import { createComputerPrelude } from "../src/index.ts"

test("a window helper calls the eval bridge once and carries its receipt", async () => {
  const calls: unknown[] = []
  const computer = createComputerPrelude({
    async computer(data) {
      calls.push(data)
      return { value: null, toolCallId: "k", auditIds: ["42"] }
    },
    async computer_actions() {
      throw new TypeError("wrong bridge")
    },
  })
  const result = await computer.window("101").type("`literal`")
  expect(calls).toEqual([
    {
      action: "call",
      chain: [
        { method: "window", args: ["101"] },
        { method: "type", args: ["`literal`"] },
      ],
    },
  ])
  expect(result.auditIds).toEqual(["42"])
  expect("run" in computer).toBe(false)
})

test("a batch passes its target and ordered actions in one bridge request", async () => {
  const computer = createComputerPrelude({
    async computer() {
      throw new TypeError("wrong bridge")
    },
    async computer_actions(data) {
      return data
    },
  })
  const actions = [{ action: "type", text: "hi" }, { action: "screenshot" }] as const
  expect(await computer.window("101").batch(actions)).toEqual({ action: "batch", target: "101", actions })
  expect(() => computer.window("")).toThrow(TypeError)
})
