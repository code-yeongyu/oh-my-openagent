import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import {
  COMPUTER_ENGINE,
  computerEngineFiles,
  computerEnginePayloadDir,
  isComputerEngineHost,
} from "@oh-my-opencode/omo-computer-engine"
import {
  type ChildEngine,
  EngineTransportError,
  launchEngine,
  type LaunchOptions,
} from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"
import type { ComputerSettings } from "@oh-my-opencode/senpi-desktop-tool/registration"

import { executableHeader } from "../../../../omo-computer-engine/test/executable-header"
import { ALLOWING_HOST, noConsentFile, neverStopped, notDiagnosed } from "./eval-binding.test-support"
import { createComputerEvalRuntime, type EvalHost } from "./eval-engine"

const displays = { action: "call", chain: [{ method: "displays" }] }
const never = new AbortController().signal

const idle = { cell: never, turn: never, kernel: never, context: never, session: never }
const host = ALLOWING_HOST

const runtimeOver = (options: ComputerSettings, session: EvalHost, launch?: typeof launchEngine) =>
  createComputerEvalRuntime(options, session, launch, noConsentFile)

/** Engines that answer every read. `hold` keeps the next starts or requests open until their signal aborts. */
function engines() {
  const starts: LaunchOptions[] = []
  const running = new Set<number>()
  const ends: (() => Promise<void>)[] = []
  const hold = { start: false, request: false }
  let onHeld = () => {}
  const aborted = (signal: AbortSignal | undefined) =>
    new Promise<never>((_, reject) => {
      const stop = () => reject(Object.assign(new Error("cancelled"), { code: "COMPUTER_CANCELLED" }))
      if (signal?.aborted) return stop()
      signal?.addEventListener("abort", stop, { once: true })
      onHeld()
    })
  async function launch(options: LaunchOptions): Promise<ChildEngine> {
    starts.push(options)
    if (hold.start) await aborted(options.signal)
    const pid = starts.length
    running.add(pid)
    const exited = Promise.withResolvers<void>()
    const end = () => {
      running.delete(pid)
      exited.resolve()
      return exited.promise
    }
    ends.push(end)
    return {
      backend: "child",
      pid,
      exited: exited.promise,
      request: async (_step, signal) => (hold.request ? aborted(signal) : []),
      appInFront: async () => undefined,
      isStopped: async () => false,
      diagnose: notDiagnosed,
      liftStop: neverStopped,
      grantForeground: async () => {},
      userMessage: async () => {},
      releaseDesktop: async () => {},
      close: async () => end(),
    }
  }
  return {
    starts,
    running,
    ends,
    hold,
    launch,
    held: () => new Promise<void>((resolve) => (onHeld = resolve)),
  }
}

const thisHost = `${process.platform}-${process.arch}`
const { OMO_PACKAGE_DIR: outerPackageDir, OMO_BIN: outerBin } = process.env
let packageDir: string | undefined
afterEach(() => {
  if (outerPackageDir === undefined) delete process.env.OMO_PACKAGE_DIR
  else process.env.OMO_PACKAGE_DIR = outerPackageDir
  if (outerBin !== undefined) process.env.OMO_BIN = outerBin
  if (packageDir !== undefined) rmSync(packageDir, { recursive: true, force: true })
  packageDir = undefined
})

/** A package as the launcher names it to this process, and the path of its engine. */
function installPackage(): string {
  if (!isComputerEngineHost(thisHost)) throw new Error(`no engine for ${thisHost}`)
  packageDir = mkdtempSync(join(tmpdir(), "omo-eval-engine-"))
  const dir = join(packageDir, computerEnginePayloadDir(thisHost))
  mkdirSync(dir, { recursive: true })
  for (const file of computerEngineFiles(thisHost)) {
    writeFileSync(join(dir, file), executableHeader(thisHost), { mode: 0o755 })
  }
  process.env.OMO_PACKAGE_DIR = packageDir
  return join(dir, COMPUTER_ENGINE)
}

const settings = resolveComputerSettings({
  enginePath: "/engine",
  showCursor: false,
  intervention: "pause",
  auditLog: { enabled: false },
  screenshotGc: { staleMs: 600_000 },
})

describe("computer eval engine", () => {
  test("nothing starts before the first call, and calls share one engine", async () => {
    const fake = engines()
    const runtime = runtimeOver(settings, host, fake.launch)
    expect(runtime.enginePid()).toBeUndefined()
    expect(fake.starts).toHaveLength(0)
    const answers = await Promise.all([1, 2].map((id) => runtime.dispatch(String(id), displays, never, idle)))
    expect(answers).toMatchObject([{ toolCallId: "1", value: [] }, { toolCallId: "2" }])
    expect(fake.starts).toMatchObject([
      {
        command: "/engine",
        stopPath: {},
        session: {
          showCursor: false,
          intervention: "pause",
          settings: { audit_log: { enabled: false }, screenshot_gc: { stale_ms: 600_000 } },
        },
      },
    ])
  })

  test("every engine is told what the user's telemetry setting says when it starts", async () => {
    const fake = engines()
    let telemetry = false
    const runtime = runtimeOver(settings, { ...host, telemetry: () => telemetry }, fake.launch)
    await runtime.dispatch("1", displays, never, idle)
    await runtime.close()
    telemetry = true
    await runtime.dispatch("2", displays, never, idle)
    expect(fake.starts.map(({ session }) => session?.telemetry)).toEqual([false, true])
  })

  test("each frame is asked for in the size the model of that moment can aim in", async () => {
    const fake = engines()
    const asked: unknown[] = []
    let model: { id: string; provider: string; api: string } | undefined
    const runtime = runtimeOver(
      resolveComputerSettings({ enginePath: "/engine", maxWidth: 1000, screenshotMaxBytes: 7 }),
      { ...host, model: () => model },
      async (options) => {
        const engine = await fake.launch(options)
        return {
          ...engine,
          request: async (step) => {
            asked.push(step.params)
            return JSON.parse('{"frameId":"f","width":1,"height":1}')
          },
        }
      },
    )
    const screenshot = { action: "call", chain: [{ method: "screenshot", args: ["101"] }] }
    await runtime.dispatch("k", screenshot, never, idle)
    model = { id: "claude-opus-5-5", provider: "anthropic", api: "anthropic-messages" }
    await runtime.dispatch("k", screenshot, never, idle)
    expect(asked).toEqual([
      { target: "101", caps: { maxWidth: 1000, maxHeight: 2400, maxBytes: 7 } },
      { target: "101", caps: { maxWidth: 1000, maxHeight: 896, maxBytes: 7 } },
    ])
  })

  test("the kernel gets the picture of a screenshot with a second call", async () => {
    const fake = engines()
    const frame = '{"frameId":"f","width":1,"height":1,"image":{"mime":"image/png","data":"cGl4ZWxz"}}'
    const runtime = runtimeOver(settings, host, async (options) => ({
      ...(await fake.launch(options)),
      request: async () => JSON.parse(frame),
    }))
    const screenshot = { action: "call", chain: [{ method: "screenshot", args: ["101"] }] }
    expect(await runtime.dispatch("k", screenshot, never, idle)).toMatchObject({ picture: { frameId: "f" } })
    expect(await runtime.dispatch("k", { action: "picture", frameId: "f" }, never, idle)).toEqual({
      type: "image",
      data: "cGl4ZWxz",
      mimeType: "image/png",
    })
  })

  test("a missing engine is an answer the kernel can read", async () => {
    delete process.env.OMO_BIN
    const runtime = runtimeOver(resolveComputerSettings({}), host)
    expect(await runtime.dispatch("k", displays, never, idle)).toMatchObject({
      value: null,
      auditIds: [],
      failure: { code: "COMPUTER_ENGINE_UNAVAILABLE" },
    })
  })

  test.skipIf(process.platform === "win32")(
    "without engine_path the installed package's engine starts, and a broken package is named",
    async () => {
      const fake = engines()
      const installed = installPackage()
      const start = () => runtimeOver(resolveComputerSettings({}), host, fake.launch)

      expect(await start().dispatch("k", displays, never, idle)).toMatchObject({ value: [] })
      chmodSync(installed, 0o644)
      expect(await start().dispatch("k", displays, never, idle)).toMatchObject({
        failure: { code: "COMPUTER_ENGINE_UNAVAILABLE", message: expect.stringContaining(dirname(installed)) },
      })

      expect(fake.starts.map(({ command }) => command)).toEqual([installed])
    },
  )

  test("closing cancels the running call, ends the engine, and the next call starts another", async () => {
    const fake = engines()
    const runtime = runtimeOver(settings, host, fake.launch)
    await runtime.dispatch("first", displays, never, idle)
    fake.hold.request = true
    const held = fake.held()
    const call = runtime.dispatch("held", displays, never, idle)
    await held
    await runtime.close()
    expect(await call).toMatchObject({ failure: { code: "COMPUTER_CANCELLED" } })
    expect(fake.running.size).toBe(0)
    fake.hold.request = false
    expect(await runtime.dispatch("next", displays, never, idle)).toMatchObject({ value: [] })
    expect(fake.starts).toHaveLength(2)
  })

  test("a call cancelled while it starts the engine leaves none, and one that waited starts its own", async () => {
    const fake = engines()
    const runtime = runtimeOver(settings, host, fake.launch)
    fake.hold.start = true
    const cell = new AbortController()
    const held = fake.held()
    const owner = runtime.dispatch("owner", displays, cell.signal, idle)
    await held
    const waiting = runtime.dispatch("waiting", displays, never, idle)
    fake.hold.start = false
    cell.abort()
    expect(await owner).toMatchObject({ failure: { code: "COMPUTER_CANCELLED" } })
    expect(await waiting).toMatchObject({ value: [] })
    expect(fake.starts).toHaveLength(2)
    expect(fake.running).toEqual(new Set([2]))
  })

  test("a call cancelled while it waits for another call's engine start ends at once", async () => {
    const fake = engines()
    const runtime = runtimeOver(settings, host, fake.launch)
    fake.hold.start = true
    const [starter, waiter] = [new AbortController(), new AbortController()]
    const held = fake.held()
    const owner = runtime.dispatch("owner", displays, starter.signal, idle)
    await held
    const waiting = runtime.dispatch("waiting", displays, waiter.signal, idle)
    const late = runtime.dispatch("late", displays, AbortSignal.abort(), idle)
    waiter.abort()
    // The start is still held, so only the callers' own signals can end these two.
    for (const answer of [await waiting, await late]) {
      expect(answer).toMatchObject({
        failure: { code: "COMPUTER_CANCELLED", disposition: { delivery: "not_delivered", retry: "safe" } },
      })
    }
    expect(fake.starts).toHaveLength(1)
    starter.abort()
    await owner
  })

  test("an engine of another protocol at engine_path is an answer that names the setting", async () => {
    const rogue = join(import.meta.dir, "../../../../omo-computer-sdk/test/fixtures/rogue-engine.mjs")
    const commands: string[] = []
    const runtime = runtimeOver(settings, host, ({ command, ...options }) => {
      commands.push(command)
      return launchEngine({ ...options, command: process.execPath, args: [rogue, "old-abi"] })
    })
    for (const id of ["first", "second"]) {
      expect(await runtime.dispatch(id, displays, never, idle)).toMatchObject({
        value: null,
        auditIds: [],
        failure: {
          code: "COMPUTER_ENGINE_INCOMPATIBLE",
          message: expect.stringContaining("computer.engine_path"),
          disposition: { delivery: "not_delivered", retry: "safe" },
        },
      })
      expect(runtime.enginePid()).toBeUndefined()
    }
    expect(commands).toEqual(["/engine", "/engine"])
  })

  test("an engine that exited is replaced", async () => {
    const fake = engines()
    const runtime = runtimeOver(settings, host, fake.launch)
    await runtime.dispatch("first", displays, never, idle)
    await fake.ends[0]?.()
    await runtime.dispatch("second", displays, never, idle)
    expect(runtime.enginePid()).toBe(2)
  })

  test("an engine replaced after a lost answer gets no input before a read", async () => {
    const sent: string[] = []
    const launch = async (): Promise<ChildEngine> => {
      const exited = Promise.withResolvers<undefined>()
      const first = sent.length === 0
      return {
        backend: "child",
        pid: 1,
        exited: exited.promise,
        appInFront: async () => undefined,
        isStopped: async () => false,
        diagnose: notDiagnosed,
        liftStop: neverStopped,
        grantForeground: async () => {},
        userMessage: async () => {},
        releaseDesktop: async () => {},
        close: async () => exited.resolve(undefined),
        async request({ method }) {
          if (method === "observe") return JSON.parse('{"generation":1,"cuts":[]}')
          sent.push(method)
          if (first) {
            exited.resolve(undefined)
            throw new EngineTransportError("COMPUTER_ENGINE_EXITED", "gone", {
              delivery: "delivery_uncertain",
              retry: "unsafe",
            })
          }
          return JSON.parse(
            '{"effect":"unverifiable","disposition":{"delivery":"delivered_unverified","retry":"unsafe"},"auditIds":[]}',
          )
        },
      }
    }
    const runtime = runtimeOver(settings, host, launch)
    const type = { action: "call", chain: [{ method: "type", args: ["101", "a"] }] }
    const observe = { action: "call", chain: [{ method: "observe", args: ["101"] }] }
    expect(await runtime.dispatch("lost", type, never, idle)).toMatchObject({
      failure: { code: "COMPUTER_ENGINE_EXITED" },
    })
    expect(await runtime.dispatch("caught", type, never, idle)).toMatchObject({ failure: { reason: "needs_observe" } })
    expect(sent).toEqual(["typeText"])
    await runtime.dispatch("read", observe, never, idle)
    expect(await runtime.dispatch("after", type, never, idle)).toMatchObject({ stop: null })
    expect(sent).toEqual(["typeText", "typeText"])
  })

  test("what the engine says of the desktop reaches the user", async () => {
    const fake = engines()
    const told: string[] = []
    const runtime = runtimeOver(settings, { ...host, warnUser: (message) => void told.push(message) }, fake.launch)
    await runtime.dispatch("first", displays, never, idle)
    fake.starts[0]?.onDesktopLeft?.("left")
    expect(told).toEqual(["left"])
  })
})
