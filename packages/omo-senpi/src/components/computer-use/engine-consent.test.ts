import { afterEach, expect, test } from "bun:test"
import { chmod, mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ChildEngine, LaunchOptions } from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import { handOverConsent } from "./consent-file"
import { ALLOWING_HOST, neverStopped, notDiagnosed } from "./eval-binding.test-support"
import { createComputerEvalRuntime } from "./eval-engine"

const never = new AbortController().signal
/** Windows gets no file: the engine there cannot check whose it is yet. */
const withFile = test.skipIf(process.platform === "win32")
const lifetimes = { cell: never, turn: never, kernel: never, context: never, session: never }
const displays = { action: "call", chain: [{ method: "displays" }] }

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

/** A runtime over an engine that notes what its consent file says at every request. */
async function subject({ failsToStart = false, runtimeDir = "" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "omo-engine-consent-"))
  roots.push(root)
  const directory = join(root, runtimeDir)
  const rules = { computer: { read: "allow", exec: "allow" } }
  const seen: unknown[] = []
  const logged: string[] = []
  let env: NodeJS.ProcessEnv = {}
  let exit = () => {}
  let onLaunch = async () => {}
  const grants = async () => {
    const path = env.OMO_COMPUTER_CONSENT_FILE
    const text = path === undefined ? undefined : await readFile(path, "utf8").catch(() => undefined)
    return text === undefined ? "none" : JSON.parse(JSON.parse(text).body).view.grants.join(" ")
  }
  async function launch(options: LaunchOptions): Promise<ChildEngine> {
    env = options.env ?? {}
    seen.push(`start: ${await grants()}`)
    await onLaunch()
    if (failsToStart) throw new Error("no engine")
    const exited = Promise.withResolvers<void>()
    exit = exited.resolve
    return {
      backend: "child",
      pid: 1,
      exited: exited.promise,
      async request() {
        seen.push(await grants())
        return []
      },
      appInFront: async () => undefined,
      isStopped: async () => false,
      diagnose: notDiagnosed,
      liftStop: neverStopped,
      grantForeground: async () => {},
      userMessage: async () => {},
      releaseDesktop: async () => {},
      close: async () => exit(),
    }
  }
  const runtime = createComputerEvalRuntime(
    resolveComputerSettings({ enginePath: "/engine" }),
    {
      ...ALLOWING_HOST,
      log: { warn: (message) => void logged.push(message) },
      context: () => undefined,
      permissions: {
        getSettings: () => ({ permission: rules }),
        getPermissionPreset: () => "full-access",
        getFlag: () => undefined,
      },
    },
    launch,
    (decisions) => handOverConsent(decisions, directory),
  )
  return {
    runtime,
    rules,
    seen,
    logged,
    env: () => env,
    exit: () => exit(),
    launching: (step: () => Promise<void>) => (onLaunch = step),
    call: () => runtime.dispatch("k", displays, never, lifetimes),
    left: () => readdir(directory),
    directory,
  }
}

test.skipIf(process.platform !== "win32")(
  "on Windows the engine starts without a file, which is no fault to log",
  async () => {
    const { call, seen, logged, left } = await subject()
    await call()
    expect({ seen, logged, left: await left() }).toEqual({ seen: ["start: none", "none"], logged: [], left: [] })
  },
)

withFile("the engine starts with the user's rules beside the process's own environment", async () => {
  const { call, seen, env } = await subject()
  await call()
  expect(seen).toEqual(["start: computer:read computer:exec", "computer:read computer:exec"])
  expect(env().PATH).toBe(process.env.PATH)
})

withFile(
  "a rule the user changed is in the file before the next request, also for calls that come together",
  async () => {
    const { call, seen, rules } = await subject()
    await call()
    rules.computer.exec = "deny"
    await Promise.all([call(), call()])
    rules.computer.exec = "allow"
    await call()
    expect(seen.slice(2)).toEqual(["computer:read", "computer:read", "computer:read computer:exec"])
  },
)

withFile("a rule changed while the engine starts counts for the call that started it", async () => {
  const { call, seen, rules, launching } = await subject()
  launching(async () => void (rules.computer.exec = "deny"))
  await call()
  expect(seen).toEqual(["start: computer:read computer:exec", "computer:read"])
})

withFile("nothing is left when the engine ends, by itself or because it is closed", async () => {
  const { call, runtime, exit, left } = await subject()
  await call()
  expect(await left()).toHaveLength(1)
  exit()
  await call()
  await runtime.close()
  expect(await left()).toEqual([])
})

test("nothing is left when the engine fails to start", async () => {
  const { call, left } = await subject({ failsToStart: true })
  await expect(call()).rejects.toThrow("no engine")
  expect(await left()).toEqual([])
})

withFile("without a place for the file the engine starts without one, and the log says why", async () => {
  const inherited = ["OMO_COMPUTER_CONSENT_FILE", "OMO_COMPUTER_CONSENT_KEY"]
  for (const name of inherited) process.env[name] = "of another engine"
  try {
    const { call, seen, logged, env } = await subject({ runtimeDir: "missing" })
    await call()
    expect(seen).toEqual(["start: none", "none"])
    expect(inherited.map((name) => env()[name])).toEqual([undefined, undefined])
    expect(logged).toHaveLength(1)
  } finally {
    for (const name of inherited) delete process.env[name]
  }
})

withFile("a change that cannot be written leaves no wider file, is logged and is tried again", async () => {
  const { call, seen, logged, rules, directory, left } = await subject()
  await call()
  const own = join(directory, (await left())[0] ?? "")
  await chmod(own, 0o755)
  rules.computer.exec = "deny"
  await call()
  expect(logged).not.toEqual([])
  await chmod(own, 0o700)
  await call()
  expect(seen.slice(2)).toEqual(["none", "computer:read"])
})
