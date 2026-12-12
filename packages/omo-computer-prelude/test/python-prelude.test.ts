import { spawnSync } from "node:child_process"

import { expect, test } from "vitest"

import { computerPreludeAssets } from "../src/index.ts"

const STUB = `
import json
calls = []
class _Tool:
    def computer(self, **args):
        calls.append(args)
        if args.get("chain", [{}])[-1].get("method") == "type":
            return {"hasError": True, "details": {"code": "TargetNotFound", "message": "gone", "data": {"x": 1}}}
        return {"details": {"value": None, "report": {"effect": "unverifiable"}, "auditIds": ["A1"]}}
tool = _Tool()
`

const DRIVE = `
out = {"click": computer.click({"target": "101", "x": 1, "y": 2})}
computer.clipboard.read()
computer.window({"app": "Code"}).click({"x": 3, "y": 4})
try:
    computer.type({"text": "hi"})
except computer.ComputerError as error:
    out["error"] = {"code": error.code, "message": str(error), "data": error.data}
out["hasRun"] = hasattr(computer, "run")
out["calls"] = calls
print(json.dumps(out))
`

test("the Python computer global makes the same tool.computer calls as the JS one", () => {
  const run = spawnSync("python3", ["-c", STUB + computerPreludeAssets.python + DRIVE], { encoding: "utf8" })
  expect(run.stderr).toBe("")
  const out = JSON.parse(run.stdout)

  expect(out.click).toEqual({ value: null, report: { effect: "unverifiable" }, auditIds: ["A1"] })
  expect(out.error).toEqual({ code: "TargetNotFound", message: "gone", data: { x: 1 } })
  expect(out.hasRun).toBe(false)
  expect(out.calls).toEqual([
    { action: "call", chain: [{ method: "click", args: [{ target: "101", x: 1, y: 2 }] }] },
    { action: "call", chain: [{ method: "clipboard.read", args: [{}] }] },
    {
      action: "call",
      chain: [
        { method: "windows", args: [{ app: "Code" }] },
        { method: "click", args: [{ x: 3, y: 4 }] },
      ],
    },
    { action: "call", chain: [{ method: "type", args: [{ text: "hi" }] }] },
  ])
})
