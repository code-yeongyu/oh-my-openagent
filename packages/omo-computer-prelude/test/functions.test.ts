import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"

import { ComputerCellStopped, createComputerPrelude } from "../src/index.ts"

test("a window helper calls the eval bridge once and carries its receipt", async () => {
  const calls: unknown[] = []
  const computer = createComputerPrelude(async (data) => {
    calls.push(data)
    return { value: null, toolCallId: "k", auditIds: ["42"] }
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
  const computer = createComputerPrelude(async (data) => data)
  const actions = [{ action: "type", text: "hi" }, { action: "screenshot" }] as const
  expect(await computer.window("101").batch(actions)).toEqual({ action: "batch", target: "101", actions })
  expect(() => computer.window("")).toThrow(TypeError)
})

const stopped = {
  stop: { step: 2, effect: "refused" },
  report: { effect: "refused", observation: { untrustedText: true } },
  observation: { generation: 7 },
  auditIds: ["a", "b"],
  unreleased: [{ app: "Notes", code: "Internal", message: "Internal" }],
}

test("both JS bridge paths reject a stopped receipt and leave subsequent refusal to the host", async () => {
  const calls: string[] = []
  const refusal = Object.assign(new Error("observe first"), { code: "ControlRequired", reason: "needs_observe" })
  const computer = createComputerPrelude(async (data): Promise<object> => {
    if (data.action === "batch") {
      calls.push(`batch:${data.actions.length}`)
      return stopped
    }
    const last = data.chain.at(-1)
    if (!last) throw new TypeError("Expected a bridge action")
    calls.push(last.method)
    if (calls.length === 2) throw refusal
    return { stop: { step: 1, effect: "partial" } }
  })
  const action = { action: "type", text: "hi" } as const
  const failure = computer.batch([action, action, action, action])
  await expect(failure).rejects.toBeInstanceOf(ComputerCellStopped)
  await expect(failure).rejects.toMatchObject({ ...stopped, step: 2 })
  await expect(computer.type("third")).rejects.toBe(refusal)
  await expect(computer.window("101").click(1, 2)).rejects.toMatchObject({ step: 1, report: null, observation: null })
  expect(calls).toEqual(["batch:4", "type", "click"])
})

test("a failed call names the apps the engine did not take back", async () => {
  const computer = createComputerPrelude(async () => ({
    failure: { code: "InvalidTarget" },
    unreleased: stopped.unreleased,
  }))
  await expect(computer.type("next")).rejects.toMatchObject({ code: "InvalidTarget", unreleased: stopped.unreleased })
})

test("the Python bridge exposes the same stop and forwards the next call", () => {
  execFileSync("python3", ["-B", "test/stop.py"], {
    cwd: new URL("../", import.meta.url),
    input: JSON.stringify(stopped),
  })
})

test("the Python prelude compiles and rejects bare stopping reports", () => {
  const root = new URL("../", import.meta.url)
  const cache = mkdtempSync(join(tmpdir(), "omo-computer-prelude-"))
  try {
    execFileSync("python3", ["-m", "py_compile", "src/computer.py"], {
      cwd: root,
      env: { ...process.env, PYTHONPYCACHEPREFIX: cache },
    })
  } finally {
    rmSync(cache, { recursive: true, force: true })
  }
  execFileSync("python3", ["-B", "test/stop.py"], { cwd: root, input: JSON.stringify(stopped) })
})

test("a stopped bridge exposes only a safe generation", async () => {
  const reply = async () => ({ ...stopped, observation: { generation: 7, selectedText: "private selection" } })
  const computer = createComputerPrelude(reply)
  await expect(computer.type("text")).rejects.toHaveProperty("observation", { generation: 7 })
  await expect(computer.batch([{ action: "screenshot" }])).rejects.toHaveProperty("observation", { generation: 7 })
})

test("a late replacement read keeps its mark through the prelude", async () => {
  const receipt = { stop: null, value: [{ generation: 4, readAfterStep: 2 }] }
  const { batch } = createComputerPrelude(async () => receipt)
  expect(await batch([{ action: "screenshot" }])).toEqual(receipt)
})
