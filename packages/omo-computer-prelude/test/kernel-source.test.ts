import { execFileSync } from "node:child_process"
import { join } from "node:path"

import { expect, test } from "vitest"

import { KERNEL_SOURCE } from "../src/index.ts"

const generator = join(import.meta.dirname, "../scripts/generate-kernel-source.ts")

test("the kernel sources are what the generator renders", () => {
  execFileSync("bun", [generator, "--check"], { stdio: "inherit" })
})

test("the JavaScript kernel gets one global that sends through the binding", async () => {
  const sent: unknown[] = []
  const scope: { computer?: { displays(): Promise<unknown> } } = {}
  const tool = { __eval_binding__: async (call: unknown) => void sent.push(call) }
  new Function("tool", "globalThis", KERNEL_SOURCE.javascript)(tool, scope)
  expect(Object.keys(scope)).toEqual(["computer"])
  await scope.computer?.displays()
  expect(sent).toEqual([{ name: "computer", input: { action: "call", chain: [{ method: "displays", args: [] }] } }])
})

test("the Python kernel gets one global that sends through the binding", () => {
  const cell = `
import json, sys
sent = []
scope = {"tool": {"__eval_binding__": lambda **call: sent.append(call)}}
before = set(scope) | {"__builtins__"}
exec(sys.stdin.read(), scope)
scope["computer"].displays()
print(json.dumps({"names": sorted(set(scope) - before), "sent": sent}))
`
  const output = execFileSync("python3", ["-B", "-c", cell], { input: KERNEL_SOURCE.python, encoding: "utf8" })
  expect(JSON.parse(output)).toEqual({
    names: ["computer"],
    sent: [{ name: "computer", input: { action: "call", chain: [{ method: "displays" }] } }],
  })
})
