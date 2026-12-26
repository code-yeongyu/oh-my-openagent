import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { enginePid } from "./computer-eval-engine-pid.mjs"

const roots = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function runtimeWith(files) {
  const root = mkdtempSync(join(tmpdir(), "computer-eval-engine-pid-"))
  roots.push(root)
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text)
  return root
}

test("the engine is found by its pid file or by its desktop's log", () => {
  expect(enginePid(runtimeWith({ "engine.pid": "4242" }))).toBe(4242)
  expect(enginePid(runtimeWith({ "fake-sink-4243.log": "" }))).toBe(4243)
  expect(enginePid(runtimeWith({}))).toBeUndefined()
})

// Signalling 0, 1 or a negative number reaches a process group or every process, never one engine.
test.each(["", "0", "1", "-5", "1.5", "engine"])("a pid file with %j names no engine", (text) => {
  expect(enginePid(runtimeWith({ "engine.pid": text }))).toBeUndefined()
})
