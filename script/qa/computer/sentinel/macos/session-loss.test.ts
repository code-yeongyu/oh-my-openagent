import { afterAll, describe, expect, spyOn, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ConsoleLostError } from "../console.ts"
import { type HelperPaths, MacSession } from "./session.ts"
import { onSecondDesktop } from "./spaces.ts"

// Fake helpers that each journal their commands. Like the native ones, each refuses for itself: one can report the
// loss while the others would still post. A file named after a flag makes that fault happen.
const FAKE = `
import { appendFileSync, existsSync } from "node:fs"
const [, , role, dir, ...args] = process.argv
const facts = (onConsole) => ({ readable: true, onConsole, loginDone: true, screenLocked: false })
const emit = (...values) => process.stdout.write(values.map((value) => JSON.stringify({ t: Date.now(), ...value }) + "\\n").join(""))
const lost = { kind: "console_lost", input: "key", console: facts(false), mayBeDown: [] }
if (args.includes("--console")) {
  emit({ ctl: "console", console: facts(true) })
  process.exit(0)
}
emit({ ctl: role === "recorder" ? "ready" : "hello", pid: process.pid, window: 1, frontmost: !existsSync(dir + "/typist-behind") })
for await (const line of console) {
  const command = line.trim()
  if (command === "") continue
  appendFileSync(dir + "/journal", role + " " + command + "\\n")
  if (command === "reset") emit({ ctl: "reset" })
  if (command === "lose") emit(lost)
  if (command.startsWith("move-space")) emit(existsSync(dir + "/lost-on-the-way") ? lost : { ctl: "space_moved", switched: true })
  if (command === "start" && existsSync(dir + "/lost-at-start")) emit({ kind: "start" }, lost)
  else if (command === "start") emit({ kind: "start" })
}
`

const root = mkdtempSync(join(tmpdir(), "sentinel-loss-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

function rig(...flags: string[]) {
  const dir = mkdtempSync(join(root, "run-"))
  writeFileSync(join(dir, "fake.mjs"), FAKE)
  for (const flag of flags) writeFileSync(join(dir, flag), "")
  const fake = (role: string): string => {
    const path = join(dir, role)
    writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${join(dir, "fake.mjs")}' ${role} '${dir}' "$@"\n`)
    chmodSync(path, 0o755)
    return path
  }
  const helpers = {
    recorder: fake("recorder"),
    typist: fake("typist"),
    planter: fake("planter"),
    typistApp: "",
    idle: fake("idle"),
    idleApp: "",
  }
  return { dir, helpers, journal: () => readFileSync(join(dir, "journal"), "utf8").trim().split("\n") }
}

const NEVER = new Promise<never>(() => {})
const LONG_MS = 600_000

// The fake helpers are POSIX shell launchers; the helpers they stand in for exist only on macOS.
describe.skipIf(process.platform === "win32")("a session that fails to open", () => {
  const moving = (helpers: HelperPaths, moved: boolean) =>
    MacSession.open({
      helpers,
      targetPids: [],
      withPlanter: true,
      beforeTypist: async (session) => {
        const answered = session.planter?.next((line) => line.ctl === "space_moved", 4_000, "the second desktop")
        session.planter?.send("move-space 124")
        await answered
        if (!moved) throw new Error("no Space to the right was shown")
        return async () => session.planter?.send("move-space 123")
      },
    })

  test("after its setup moved to the second desktop goes back to the first", async () => {
    const { helpers, journal } = rig("typist-behind")
    await expect(moving(helpers, true)).rejects.toThrow("typist could not become the frontmost app")
    expect(journal()).toEqual(["planter move-space 124", "planter move-space 123"])
  })

  test("because its setup did not move goes nowhere", async () => {
    const { helpers, journal } = rig()
    await expect(moving(helpers, false)).rejects.toThrow("no Space to the right was shown")
    expect(journal()).toEqual(["planter move-space 124"])
  })
})

describe.skipIf(process.platform === "win32")("a session whose console was lost", () => {
  test("sends no command to a helper that did not see the loss itself", async () => {
    const { helpers, journal } = rig()
    const session = await MacSession.open({ helpers, targetPids: [], withPlanter: true })
    const run = onSecondDesktop(session, () =>
      session.segment(
        async () => {
          session.typist?.send("lose")
          await NEVER
        },
        LONG_MS,
        "idle",
      ),
    )
    const said = spyOn(console, "error").mockImplementation(() => {})
    try {
      await expect(run).rejects.toBeInstanceOf(ConsoleLostError)
      expect(said).not.toHaveBeenCalled()
    } finally {
      said.mockRestore()
    }
    expect(() => session.planter?.send("pointer")).toThrow(ConsoleLostError)
    await session.close()
    expect(journal().filter((line) => line.startsWith("planter"))).toEqual([])
  })

  test("ends the way back to the first desktop with the loss, not with a wait that ran out", async () => {
    const { helpers } = rig("lost-on-the-way")
    const session = await MacSession.open({ helpers, targetPids: [], withPlanter: true })
    await expect(onSecondDesktop(session, async () => true)).rejects.toBeInstanceOf(ConsoleLostError)
    await session.close()
  })

  test("does not begin the act of a segment that lost it at its start", async () => {
    const { helpers } = rig("lost-at-start")
    const session = await MacSession.open({ helpers, targetPids: [], withPlanter: false })
    let acted = false
    const act = async () => {
      acted = true
    }
    await expect(session.segment(act, LONG_MS, "idle")).rejects.toBeInstanceOf(ConsoleLostError)
    await session.close()
    expect(acted).toBe(false)
  })
})
