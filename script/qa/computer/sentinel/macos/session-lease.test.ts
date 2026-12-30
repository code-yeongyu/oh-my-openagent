import { afterAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ConsoleLostError } from "../console.ts"
import { MacSession } from "./session.ts"

// Fake helpers for a session around a lease: the typist journals its commands, and its console check answers held the
// first time and lost from then on once `lost` exists.
const FAKE = `
import { appendFileSync, existsSync } from "node:fs"
const [, , role, dir, ...args] = process.argv
const emit = (value) => process.stdout.write(JSON.stringify({ t: Date.now(), ...value }) + "\\n")
if (args.includes("--console")) {
  emit({ ctl: "console", console: { readable: true, onConsole: !existsSync(dir + "/lost"), loginDone: true, screenLocked: false } })
  process.exit(0)
}
emit(role === "typist" ? { ctl: "hello", pid: process.pid, window: 1, frontmost: true } : { ctl: "ready" })
for await (const line of console) {
  const [command] = line.trim().split(" ")
  appendFileSync(dir + "/journal", role + " " + command + "\\n")
  if (command === "reset") emit({ ctl: "reset" })
  if (command === "start") emit({ kind: "start" })
  if (command === "stop") emit({ kind: "stop", pendingReads: 0, pendingRegistrations: 0 })
  if (command === "final") emit({ kind: "field", text: "", final: true })
}
`

const root = mkdtempSync(join(tmpdir(), "sentinel-lease-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

async function open() {
  const dir = mkdtempSync(join(root, "run-"))
  writeFileSync(join(dir, "fake.mjs"), FAKE)
  const fake = (role: string): string => {
    const path = join(dir, role)
    writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${join(dir, "fake.mjs")}' ${role} '${dir}' "$@"\n`)
    chmodSync(path, 0o755)
    return path
  }
  const helpers = {
    recorder: fake("recorder"),
    typist: fake("typist"),
    planter: "",
    typistApp: "",
    idle: "",
    idleApp: "",
  }
  return { dir, session: await MacSession.open({ helpers, targetPids: [], withPlanter: false }) }
}

describe.skipIf(process.platform === "win32")("a session around a foreground lease", () => {
  test("with an idle user it records without one keystroke", async () => {
    const { dir, session } = await open()
    let acted = false
    const events = await session.segment(
      async () => {
        acted = true
      },
      0,
      "idle",
    )
    await session.close()
    expect(acted).toBe(true)
    expect(events.map((event) => event.kind)).toEqual(["start", "stop", "field"])
    expect(readFileSync(join(dir, "journal"), "utf8").split("\n")).not.toContain("typist type")
  })

  test("a console lost before an input ends the segment, and no later input is allowed", async () => {
    const { dir, session } = await open()
    await session.holdConsole("click")
    let sent = 0
    const segment = session.segment(
      async () => {
        writeFileSync(join(dir, "lost"), "")
        await session.holdConsole("click")
        sent += 1
      },
      600_000,
      "idle",
    )
    await expect(segment).rejects.toBeInstanceOf(ConsoleLostError)
    rmSync(join(dir, "lost"))
    await expect(session.holdConsole("click")).rejects.toBeInstanceOf(ConsoleLostError)
    expect(sent).toBe(0)
    await session.close()
  })
})
