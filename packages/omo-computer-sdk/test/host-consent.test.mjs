import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeAll, expect, test } from "vitest"

import { handOverConsent } from "../../omo-senpi/src/components/computer-use/consent-file.ts"
import { createComputerEvalRuntime } from "../../omo-senpi/src/components/computer-use/eval-engine.ts"
import { resolveComputerSettings } from "../../senpi-desktop-tool/src/settings.ts"
import { buildEngine, realEngine } from "./real-engine.ts"

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

const cleanups = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const never = new AbortController().signal
const lifetimes = { cell: never, turn: never, kernel: never, context: never, session: never }

// Plain JavaScript: the type checks of this package are stricter than those of the Senpi component it loads.

/** Senpi's computer runtime over the real engine process, which reads what the user allows from the real file. */
async function session(rules) {
  let desktop
  const asked = []
  const directory = await mkdtemp(join(tmpdir(), "omo-host-consent-"))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const runtime = createComputerEvalRuntime(
    resolveComputerSettings({ enginePath: "/engine" }),
    {
      model: () => undefined,
      warnUser: () => {},
      log: { warn: () => {} },
      context: () => ({ hasUI: true, ui: { confirm: async (title) => asked.push(title) > 0 } }),
      permissions: {
        getSettings: () => ({ permission: rules }),
        getPermissionPreset: () => "full-access",
        getFlag: () => undefined,
      },
    },
    async ({ command: _command, ...options }) => {
      desktop = await realEngine(binary, {
        ...options,
        scenario: "v3-space-visit-restored.json",
        extra: { ax: { 1: { role: "window", title: "t" } } },
      })
      cleanups.push(desktop.dispose)
      return desktop.engine
    },
    (decisions) => handOverConsent(decisions, directory),
  )
  cleanups.unshift(() => runtime.close())
  return {
    runtime,
    asked,
    type: (text, target = "1") =>
      runtime.dispatch("k", { action: "call", chain: [{ method: "type", args: [target, text] }] }, never, lifetimes),
    /** The engine takes no input after a refusal until the caller has looked again. */
    look: () =>
      runtime.dispatch("k", { action: "call", chain: [{ method: "observe", args: ["1"] }] }, never, lifetimes),
    /** Input past the host, to see what the engine itself says. */
    past: (text, target = "1") => desktop.engine.request({ method: "typeText", params: { target, text } }),
    delivered: () => desktop.delivered(),
    left: () => readdir(directory),
  }
}

test("the engine follows the user's rule for input from call to call, and its file ends with it", async () => {
  const rules = { computer: "allow" }
  const { runtime, look, type, past, delivered, left } = await session(rules)
  expect(await type("one")).toHaveProperty("reports.0.effect")
  rules.computer = "deny"
  expect(await type("two")).toMatchObject({ failure: { code: "COMPUTER_NOT_ALLOWED" } })
  await expect(past("two")).rejects.toMatchObject({ code: "ControlRequired" })
  rules.computer = "allow"
  await look()
  expect((await type("three")).failure).toBeUndefined()
  expect(await delivered()).toEqual(["text one", "text three"])
  await runtime.close()
  expect(await left()).toEqual([])
})

test("one answer lets input through for one run, and then the engine refuses it", async () => {
  const { runtime, asked, look, type, past, delivered } = await session({})
  await type("one")
  await type("two")
  expect(asked).toHaveLength(1)
  await runtime.endWork()
  await expect(past("late")).rejects.toMatchObject({ code: "ControlRequired" })
  await look()
  await type("three")
  expect(asked).toHaveLength(2)
  expect(await delivered()).toEqual(["text one", "text two", "text three"])
})

test("the screen is taken with an answer of its own that names the app in front, for one run", async () => {
  const { runtime, asked, look, type, past, delivered } = await session({ computer: "allow" })
  await type("one", "desktop")
  await type("two", "desktop")
  expect(asked).toEqual([expect.stringContaining("Notes")])
  await runtime.endWork()
  await expect(past("late", "desktop")).rejects.toMatchObject({ code: "ControlRequired" })
  await look()
  await type("three", "desktop")
  expect(asked).toHaveLength(2)
  expect(await delivered()).toEqual(["text one", "text two", "text three"])
})
