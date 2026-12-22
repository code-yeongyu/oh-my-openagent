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
  const directory = await mkdtemp(join(tmpdir(), "omo-host-consent-"))
  cleanups.push(() => rm(directory, { recursive: true, force: true }))
  const runtime = createComputerEvalRuntime(
    resolveComputerSettings({ enginePath: "/engine" }),
    {
      model: () => undefined,
      warnUser: () => {},
      log: { warn: () => {} },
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
    type: (text, target = "1") =>
      runtime.dispatch("k", { action: "call", chain: [{ method: "type", args: [target, text] }] }, never, lifetimes),
    delivered: async () => (await desktop?.delivered()) ?? [],
    left: () => readdir(directory),
  }
}

test("the engine follows the user's rule for input from call to call, and its file ends with it", async () => {
  const rules = { computer: "allow" }
  const { runtime, type, delivered, left } = await session(rules)
  expect(await type("one")).toMatchObject({ reports: [{ route: expect.any(String) }] })
  rules.computer = "deny"
  expect(await type("two")).toMatchObject({ failure: { code: "ControlRequired" } })
  rules.computer = "allow"
  await runtime.dispatch("k", { action: "call", chain: [{ method: "observe", args: ["1"] }] }, never, lifetimes)
  expect(await type("three")).toHaveProperty("reports.0.effect")
  expect(await delivered()).toEqual(["text one", "text three"])
  await runtime.close()
  expect(await left()).toEqual([])
})
