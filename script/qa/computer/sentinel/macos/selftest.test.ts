import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test"
import { appendFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { PLANT_NOUN } from "../selftest-judge.ts"
import { Helper } from "./helper.ts"
import { type DisplayPower, restingDisplay } from "./hidden-space.ts"
import { runSelfTest } from "./selftest.ts"
import type { MacSession } from "./session.ts"

// Fake helpers speak the native helpers' protocol without macOS. `held` is what the session dictionary answers when
// the self-test asks; the console is lost right after the recorder's start marker, or when the pointer is hovered.
const FAKE = `
import { appendFileSync } from "node:fs"
const [, , role, journal, held, ...args] = process.argv
const facts = (onConsole) => ({ readable: true, onConsole, loginDone: true, screenLocked: false })
const emit = (value) => process.stdout.write(JSON.stringify({ t: Date.now(), ...value }) + "\\n")
appendFileSync(journal, role + " " + args.join(" ") + "\\n")
if (args.includes("--console")) {
  emit({ ctl: "console", console: facts(held === "held") })
  process.exit(0)
}
emit({ ctl: role === "recorder" ? "ready" : "hello", pid: process.pid, window: 1, frontmost: true })
for await (const line of console) {
  const [command] = line.trim().split(" ")
  appendFileSync(journal, role + " < " + command + "\\n")
  if (command === "reset") emit({ ctl: "reset" })
  if (command === "type") emit({ kind: "typed", index: 0, char: "a" })
  if (command === "start") {
    emit({ kind: "start" })
    emit({ kind: "console_lost", input: "key", console: facts(false), mayBeDown: [] })
  }
  if (command === "hover-top") emit({ kind: "console_lost", input: "pointer", console: facts(false), mayBeDown: [] })
}
`

let dir = ""
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sentinel-selftest-"))
  writeFileSync(join(dir, "fake.mjs"), FAKE)
  writeFileSync(
    join(dir, "latency.json"),
    JSON.stringify({ host: "qa", p99Ms: Object.fromEntries(Object.values(PLANT_NOUN).map((noun) => [noun, 100])) }),
  )
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const REFUSAL = "sentinel: refusing to start: its login session does not hold the console; nothing was posted"

// The native check's answer from a session off the console, by a process that closed its input and has not exited yet.
const DEAF = `exec 0<&-
echo '{"ctl":"console","console":{"readable":true,"onConsole":false,"loginDone":true,"screenLocked":false}}'
exec sleep 60`

const AWAKE: DisplayPower = { sleep: async () => {}, wake: async () => {} }

async function selfTest(
  held: "held" | "lost" | "deaf",
  setUpSpaces: (session: MacSession) => Promise<string>,
  display = AWAKE,
) {
  const journal = join(dir, `${crypto.randomUUID()}.log`)
  appendFileSync(journal, "")
  const fake = (role: string): string => {
    const path = join(dir, role)
    const run = `exec '${process.execPath}' '${join(dir, "fake.mjs")}' ${role} '${journal}' ${held} "$@"`
    writeFileSync(path, `#!/bin/sh\n${held === "deaf" ? DEAF : run}\n`)
    chmodSync(path, 0o755)
    return path
  }
  const log = spyOn(console, "log").mockImplementation(() => {})
  try {
    const outcome = await runSelfTest({
      helpers: {
        recorder: fake("recorder"),
        typist: fake("typist"),
        planter: fake("planter"),
        idle: fake("idle"),
        typistApp: "",
        idleApp: "",
      },
      // No trial may outlast the loss: a run that waits its window out never ends inside this test's budget.
      windowMs: 600_000,
      calibrationTrials: 1,
      latencyFile: join(dir, "latency.json"),
      setUpSpaces,
      display,
    })
    const lines = log.mock.calls.map((call) => call.join(" "))
    return { outcome, lines, journal: readFileSync(journal, "utf8").trim().split("\n") }
  } finally {
    log.mockRestore()
  }
}

// The fake helpers are POSIX shell launchers; the helpers they stand in for exist only on macOS.
describe.skipIf(process.platform === "win32")("the self-test and the console", () => {
  test("off the console it refuses to start: exit 2, the cause, and no helper that could post", async () => {
    let setUp = false
    const { outcome, lines, journal } = await selfTest("lost", async () => {
      setUp = true
      return "2"
    })
    expect(outcome.exitCode).toBe(2)
    expect(lines).toEqual([REFUSAL])
    expect(setUp).toBe(false)
    expect(journal).toEqual(["typist --console"])
  })

  test("the refusal survives a check that closed its input before its exit is seen", async () => {
    const stop = Helper.prototype.stop
    const stopping = spyOn(Helper.prototype, "stop").mockImplementation(function (this: Helper) {
      const stopped = stop.call(this)
      process.kill(this.pid)
      return stopped
    })
    try {
      const { outcome, lines } = await selfTest("deaf", async () => "2")
      expect(lines).toEqual([REFUSAL])
      expect(outcome).toEqual({ exitCode: 2, receipts: ["procs 0"] })
    } finally {
      stopping.mockRestore()
    }
  })

  test("a cleanup that fails is reported next to the refusal, never instead of it", async () => {
    const stop = Helper.prototype.stop
    const stopping = spyOn(Helper.prototype, "stop").mockImplementation(async function (this: Helper) {
      await stop.call(this)
      throw new Error("stop broke")
    })
    try {
      const { outcome, lines } = await selfTest("lost", async () => "2")
      expect(lines).toEqual([REFUSAL])
      expect(outcome).toEqual({ exitCode: 2, receipts: ["cleanup FAILED: console check: stop broke", "procs 0"] })
    } finally {
      stopping.mockRestore()
    }
  })

  test("a console lost during a trial stops the run at once with one line naming the cause", async () => {
    const { outcome, lines, journal } = await selfTest("held", async () => "2")
    expect(outcome).toEqual({ exitCode: 2, receipts: ["procs 0"] })
    expect(lines).toEqual([
      "SENTINEL_SETUP spaces=2",
      "sentinel: console lost before a key post: its login session does not hold the console; no further input is posted",
    ])
    expect(journal.filter((line) => line === "recorder < start")).toHaveLength(1)
  })

  test("a console lost while the Spaces are set up stops the run before the typist starts", async () => {
    const { outcome, lines, journal } = await selfTest("held", async (session) => {
      session.planter?.send("hover-top")
      return new Promise<string>(() => {})
    })
    expect(outcome.exitCode).toBe(2)
    expect(lines).toEqual([
      "sentinel: console lost before a pointer post: its login session does not hold the console; no further input is posted",
    ])
    expect(journal.filter((line) => line.startsWith("typist"))).toEqual(["typist --console"])
  })

  test("a display still going to sleep when the console is lost is awake again before the run ends", async () => {
    const asleep = Promise.withResolvers<void>()
    const power: string[] = []
    const resting = restingDisplay({
      sleep: () => asleep.promise.then(() => void power.push("asleep")),
      wake: async () => {
        power.push("waking")
        await new Promise((resolve) => setImmediate(resolve))
        power.push("awake")
      },
    })
    const display = {
      sleep: resting.sleep,
      wake: () => {
        const woken = resting.wake()
        asleep.resolve()
        return woken
      },
    }
    const { outcome } = await selfTest(
      "held",
      async (session) => {
        void display.sleep()
        session.planter?.send("hover-top")
        return new Promise<string>(() => {})
      },
      display,
    )
    expect(outcome.exitCode).toBe(2)
    expect(power).toEqual(["asleep", "waking", "awake"])
  })

  test("a setup step that ends after the console was lost starts no further helper", async () => {
    const spawn = spyOn(Helper, "spawn")
    try {
      const { outcome } = await selfTest("held", async (session) => {
        const reported = session.nextEvent((event) => event.kind === "console_lost", 4_000, "the loss")
        session.planter?.send("hover-top")
        await reported
        return "2"
      })
      expect(outcome.exitCode).toBe(2)
      expect(spawn.mock.calls.map(([role]) => role)).toEqual(["console check", "planter", "idle"])
    } finally {
      spawn.mockRestore()
    }
  })
})
