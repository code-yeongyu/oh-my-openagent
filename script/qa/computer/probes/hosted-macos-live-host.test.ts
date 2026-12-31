import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { helper } from "./hosted-macos-live-host.ts"

const dir = mkdtempSync(join(tmpdir(), "hosted-macos-host-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function answer(name: string, report: unknown) {
  const script = join(dir, `${name}.mjs`)
  writeFileSync(script, `console.log(${JSON.stringify(JSON.stringify(report))})\n`)
  return () => helper(process.execPath, [script])
}

describe("a probe helper call", () => {
  test("that refused to post because the console was lost ends the probe instead of being graded", () => {
    const facts = { readable: true, onConsole: false, loginDone: true, screenLocked: false }
    expect(
      answer("lost", { kind: "console_lost", input: "pointer", console: facts, mayBeDown: ["left mouse button"] }),
    ).toThrow(
      "console lost before a pointer post: its login session does not hold the console; may still be down: left mouse button; no further input is posted",
    )
  })

  test("that posted is handed to the driver as it is", () => {
    expect(answer("posted", { posted: true, tag: 7 })()).toEqual({ posted: true, tag: 7 })
  })
})
