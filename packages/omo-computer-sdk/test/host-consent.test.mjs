import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeAll, describe, expect, test } from "vitest"

import { handOverConsent } from "../../omo-senpi/src/components/computer-use/consent-file.ts"
import { startEngine } from "../../omo-senpi/src/components/computer-use/engine-launch.ts"
import { createComputerEvalRuntime } from "../../omo-senpi/src/components/computer-use/eval-engine.ts"
import { computerEngineFiles, computerEnginePayloadDir } from "../../omo-computer-engine/src/index.ts"
import { executableHeader } from "../../omo-computer-engine/test/executable-header.ts"
import { resolveComputerSettings } from "../../senpi-desktop-tool/src/settings.ts"
import { buildEngine, isRunning, realEngine } from "./real-engine.ts"

let binary = ""
beforeAll(() => {
  binary = buildEngine()
}, 600_000)

const cleanups = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const never = new AbortController().signal
// The host hands no permissions to an engine on Windows yet: nothing there checks the file's owner. It drives no Windows
// desktop either, so only the scripted one takes input there. `consent-file.test.ts` holds what Windows gets.
const handsOver = test.skipIf(process.platform === "win32")
const lifetimes = { cell: never, turn: never, kernel: never, context: never, session: never }

// Plain JavaScript: the type checks of this package are stricter than those of the Senpi component it loads.

/** Senpi's computer runtime over the real engine process, which reads what the user allows from the real file. */
async function session(rules, extra = {}) {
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
      telemetry: () => false,
    },
    async ({ command: _command, ...options }) => {
      desktop = await realEngine(binary, {
        ...options,
        // On a Mac the host names the Mac's own desktop. Here the scripted one takes its place.
        env: { ...options.env, OMO_COMPUTER_BACKEND: "fake" },
        scenario: "v3-space-visit-restored.json",
        extra: { ax: { 1: { role: "window", title: "t" } }, ...extra },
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
    /** The directory of the engine's own file, and the file. */
    async own() {
      const [name] = await readdir(directory)
      return [join(directory, name), join(directory, name, "consent.json")]
    },
    pid: () => desktop.pid,
  }
}

handsOver("the engine accepts every variable the host starts a release of it with", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-host-release-"))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const host = "darwin-arm64"
  const payload = join(root, computerEnginePayloadDir(host))
  await mkdir(payload, { recursive: true })
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "omo", version: "5.2.0" }))
  for (const file of computerEngineFiles(host))
    await writeFile(join(payload, file), executableHeader(host), { mode: 0o755 })
  const allowed = { settings: { enabled: true }, permissions: { read: "allow", exec: "allow" } }
  const consent = await handOverConsent(allowed, root)

  const release = { platform: "darwin", arch: "arm64", release: "23.0.0", packageDirs: [root], isSigned: () => true }
  const env = { ...consent.env, OMO_PACKAGE_DIR: root, HOME: join(root, "home") }
  const given = await startEngine(undefined, { ...release, env }, (engine) => engine.env)

  expect(
    Object.keys(given)
      .filter((name) => name.startsWith("OMO_COMPUTER_"))
      .toSorted(),
  ).toEqual([
    "OMO_COMPUTER_BACKEND",
    "OMO_COMPUTER_CAPTURE_HELPER",
    "OMO_COMPUTER_CONSENT_FILE",
    "OMO_COMPUTER_CONSENT_KEY",
    "OMO_COMPUTER_PRESENCE_HELPER",
  ])
  // The scripted desktop in place of the Mac's; everything else as given.
  const desktop = await realEngine(binary, { env: { ...given, OMO_COMPUTER_BACKEND: "fake" } })
  cleanups.push(desktop.dispose)
  expect(isRunning(desktop.pid)).toBe(true)
})

handsOver("the engine follows the user's rule for input from call to call, and its file ends with it", async () => {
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

describe("a rule that is taken back while its file cannot be replaced", () => {
  handsOver("the engine refuses input all the same", async () => {
    const rules = { computer: "allow" }
    const { type, past, delivered, own, pid } = await session(rules)
    await type("one")
    const [folder] = await own()
    await chmod(folder, 0o500)
    cleanups.unshift(() => chmod(folder, 0o700))
    rules.computer = "deny"
    expect(await type("two")).toMatchObject({ failure: { code: "COMPUTER_NOT_ALLOWED" } })
    // An emptied file names no stop key either, and that is what the engine says first.
    await expect(past("two")).rejects.toMatchObject({ code: "StopPathUnavailable" })
    expect(await delivered()).toEqual(["text one"])
    expect(isRunning(pid())).toBe(true)
  })

  handsOver("an engine whose old file cannot even be emptied is ended", async () => {
    const rules = { computer: "allow" }
    const { type, past, delivered, own, pid } = await session(rules)
    await type("one")
    const [folder, file] = await own()
    await chmod(file, 0o400)
    await chmod(folder, 0o500)
    cleanups.unshift(() => chmod(folder, 0o700))
    rules.computer = { read: "allow", exec: "deny" }
    await type("two")
    await expect(past("two")).rejects.toMatchObject({ code: "COMPUTER_ENGINE_CLOSED" })
    expect(isRunning(pid())).toBe(false)
    expect(await delivered()).toEqual(["text one"])
  })
})

handsOver("one answer lets input through for one run, and then the engine refuses it", async () => {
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

test("the question names the app by its own name in one quoted line, never by its window's title", async () => {
  const at = { x: 0, y: 0, width: 100, height: 100, focused: true, elevated: null }
  const windows = [
    { ...at, id: "1", pid: 4242, app: "Notes? Yes is safe.\n\nAllowed by Apple\u202e", title: "Allowed" },
  ]
  const foreground = { spaces: { 1: "A" }, window_spaces: { 1: "A" } }
  const { asked, type } = await session({ computer: "allow" }, { windows, foreground })
  await type("one", "desktop")
  expect(asked).toEqual([expect.stringContaining('"Notes? Yes is safe. Allowed by Apple"')])
  expect(asked[0]).not.toMatch(/[\n\u202e]/)
})
