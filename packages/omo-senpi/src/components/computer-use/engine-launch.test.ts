import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import { computerEngineFiles, computerEnginePayloadDir } from "@oh-my-opencode/omo-computer-engine"
import { launchEngine, type LaunchOptions } from "@oh-my-opencode/omo-computer-sdk"
import { resolveComputerSettings } from "@oh-my-opencode/senpi-desktop-tool"

import { executableHeader } from "../../../../omo-computer-engine/test/executable-header"
import { type EngineStart, namingTheDesktop, startEngine } from "./engine-launch"
import { ALLOWING_HOST } from "./eval-binding.test-support"
import { type ComputerEvalRuntime, createComputerEvalRuntime } from "./eval-engine"

const HOST = "darwin-arm64"
const FILES = computerEngineFiles(HOST)
const DISPLAYS = { action: "call", chain: [{ method: "displays" }] }
const never = new AbortController().signal
const idle = { cell: never, turn: never, kernel: never, context: never, session: never }

test("a Mac's engine is told to drive that Mac, unless the environment names another desktop", () => {
  expect(namingTheDesktop({ HOME: "/home" }, "darwin")).toEqual({ HOME: "/home", OMO_COMPUTER_BACKEND: "macos" })
  const fake = { OMO_COMPUTER_BACKEND: "fake" }
  expect(namingTheDesktop(fake, "darwin")).toEqual(fake)
  // The engine has no desktop of its own choice there, and says so.
  for (const platform of ["linux", "win32"])
    expect(namingTheDesktop({ HOME: "/home" }, platform)).toEqual({ HOME: "/home" })
})

let root = ""
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "omo-engine-launch-"))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

/** A compiled omo of that version, each of whose three files says which build it is of. */
function release(version: string) {
  const packageDir = join(root, version)
  const dir = join(packageDir, computerEnginePayloadDir(HOST))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(packageDir, "package.json"), JSON.stringify({ name: "omo", version }))
  for (const file of FILES) {
    writeFileSync(join(dir, file), Buffer.concat([executableHeader(HOST), Buffer.from(`${file} ${version}`)]), {
      mode: 0o755,
    })
  }
  const options = {
    platform: "darwin",
    arch: "arm64",
    release: "23.0.0",
    packageDirs: [packageDir],
    env: { OMO_PACKAGE_DIR: packageDir, HOME: join(root, "home") },
    isSigned: () => true,
  }
  return {
    dir,
    options,
    start: (launch: (engine: EngineStart) => unknown = (engine) => engine, more: object = {}) =>
      startEngine(undefined, { ...options, ...more }, launch),
  }
}

const textOf = (path: string) => readFileSync(path).subarray(64).toString()
const fixed = () => join(root, "home/.omo/engines/omo-computer-engine", HOST)

/** What the engine that was started finds: its own file and the two helpers it was told of. */
function seenBy({ command, env = {} }: EngineStart) {
  const { OMO_COMPUTER_CAPTURE_HELPER: capture = "", OMO_COMPUTER_PRESENCE_HELPER: presence = "" } = env
  const paths = [command, capture, presence]
  return {
    builds: paths.map(textOf),
    dirs: [...new Set(paths.map(dirname))],
    modes: paths.map((path) => statSync(path).mode & 0o777),
  }
}
const allOf = (version: string) => ({
  builds: FILES.map((file) => `${file} ${version}`),
  dirs: [fixed()],
  modes: [0o755, 0o755, 0o755],
})

const engineOf = async (started: Promise<unknown>): Promise<EngineStart> => (await started) as EngineStart

describe.skipIf(process.platform === "win32")("the fixed place of the macOS engine", () => {
  test("two releases start from the same path, each with its own helpers beside it", async () => {
    const [first, second] = [release("5.2.0"), release("5.2.1")]

    const seen: unknown[] = []
    const watch = (engine: EngineStart) => {
      seen.push(seenBy(engine))
      return engine
    }
    const before = await engineOf(first.start(watch))
    const after = await engineOf(second.start(watch))

    expect(before.command).toBe(join(fixed(), "omo-computer-engine"))
    expect(after.command).toBe(before.command)
    expect(seen).toEqual([allOf("5.2.0"), allOf("5.2.1")])
    expect(after.env?.HOME).toBe(join(root, "home"))
  })

  test("an update leaves an engine that still runs its file and both its helpers", async () => {
    const running = await engineOf(release("5.2.0").start())
    // What a process keeps of its executable when the name goes to another file.
    const image = join(root, "running")
    linkSync(running.command, image)

    const updated = await engineOf(release("5.2.1").start())

    expect(textOf(image)).toBe("omo-computer-engine 5.2.0")
    expect(seenBy({ ...running, command: image }).builds).toEqual(allOf("5.2.0").builds)
    expect(seenBy(updated)).toEqual(allOf("5.2.1"))
  })

  test.each(FILES)("a changed %s is replaced before the engine starts", async (file) => {
    const build = release("5.2.0")
    await build.start()
    const placed = readdirSync(fixed()).find((name) => name.startsWith(file)) ?? ""
    writeFileSync(join(fixed(), placed), "changed")

    expect(await build.start(seenBy)).toEqual(allOf("5.2.0"))
    rmSync(join(fixed(), placed))
    expect(await build.start(seenBy)).toEqual(allOf("5.2.0"))
    chmodSync(join(fixed(), placed), 0o644)
    expect(await build.start(seenBy)).toEqual(allOf("5.2.0"))
  })

  test("nobody else can replace the files between the check and the start", async () => {
    const attempt = `
      const { DatabaseSync } = require("node:sqlite")
      const lock = new DatabaseSync(process.argv[1])
      try { lock.exec("BEGIN EXCLUSIVE"); console.log("entered") } catch { console.log("locked") }
    `
    const compete = () =>
      spawnSync("node", ["-e", attempt, join(fixed(), "launch.lock")], { encoding: "utf8" }).stdout.trim()

    expect(await release("5.2.0").start(compete)).toBe("locked")
    expect(compete()).toBe("entered")
  })

  test("two processes with two releases at once each start a complete build of their own", async () => {
    const child = join(import.meta.dir, "engine-launch.test-fixture.ts")
    const run = async (version: string) => {
      const { options } = release(version)
      const process = Bun.spawn([globalThis.process.execPath, child, JSON.stringify(options)], {
        stdout: "pipe",
        stderr: "inherit",
      })
      const [text, code] = await Promise.all([new Response(process.stdout).text(), process.exited])
      expect(code).toBe(0)
      return JSON.parse(text)
    }
    const [first, second] = await Promise.all([run("5.2.0"), run("5.2.1")])

    expect(first).toEqual(Array.from({ length: 10 }, () => allOf("5.2.0").builds))
    expect(second).toEqual(Array.from({ length: 10 }, () => allOf("5.2.1").builds))
  })

  test("a build that is not signed as a release starts where it lies and replaces nothing", async () => {
    await release("5.2.0").start()
    const unsigned = release("5.2.1")
    const isSigned = (path: string) => basename(path) !== "omo-computer-presence-helper"

    const started = await engineOf(unsigned.start(undefined, { isSigned }))

    const env = { ...unsigned.options.env, OMO_COMPUTER_BACKEND: "macos" }
    expect(started).toEqual({ command: join(unsigned.dir, "omo-computer-engine"), env })
    expect(textOf(join(fixed(), "omo-computer-engine"))).toBe("omo-computer-engine 5.2.0")
  })

  test("an engine the user named starts where it lies", async () => {
    const { options } = release("5.2.0")

    const env = { ...options.env, OMO_COMPUTER_BACKEND: "macos" }
    expect(await startEngine("/my/engine", options, (engine) => engine)).toEqual({ command: "/my/engine", env })
    expect(existsSync(fixed())).toBe(false)
  })

  test("a helper that the user's environment names is never the engine's", async () => {
    const { options, dir } = release("5.2.0")
    const names = ["OMO_COMPUTER_CAPTURE_HELPER", "OMO_COMPUTER_PRESENCE_HELPER"]
    const env = { ...options.env, ...Object.fromEntries(names.map((name) => [name, "/somebody/elses"])) }
    const helpers = (engine: EngineStart) => names.map((name) => engine.env[name])
    const started = (path: string | undefined, more: object = {}) =>
      startEngine(path, { ...options, env, ...more }, helpers)

    expect((await started(undefined)).map((path) => dirname(path ?? ""))).toEqual([fixed(), fixed()])
    expect(await started(undefined, { isSigned: () => false })).toEqual([undefined, undefined])
    expect(await started(join(dir, "omo-computer-engine"))).toEqual([undefined, undefined])
  })

  test.each([
    ["a call", (runtime: ComputerEvalRuntime) => runtime.dispatch("k", DISPLAYS, never, idle)],
    ["a diagnosis", (runtime: ComputerEvalRuntime) => runtime.dispatch("k", { action: "diagnose" }, never, idle)],
  ])("%s starts from there, under the user's consent and on the desktop they named", async (_name, use) => {
    const build = release("5.2.0")
    for (const named of [undefined, "fake"]) {
      const starts: LaunchOptions[] = []
      const note = async (options: LaunchOptions) => {
        starts.push(options)
        throw Object.assign(new Error("noted"), { code: "NOTED" })
      }
      const runtime = createComputerEvalRuntime(
        resolveComputerSettings({}),
        ALLOWING_HOST,
        note,
        async () => ({
          env: { OMO_COMPUTER_CONSENT_FILE: "/consent" },
          update: async () => {},
          remove: async () => {},
        }),
        { diagnose: note, liftStop: note },
        (path, options, launch) => {
          const desktop = named === undefined ? {} : { OMO_COMPUTER_BACKEND: named }
          const env = { ...options.env, ...build.options.env, ...desktop }
          return startEngine(path, { ...options, ...build.options, env }, launch)
        },
      )
      await use(runtime)

      expect(starts.map(({ command }) => command)).toEqual([join(fixed(), "omo-computer-engine")])
      const { command, env = {} } = starts[0] ?? { command: "" }
      expect(seenBy({ command, env })).toEqual(allOf("5.2.0"))
      expect(env).toMatchObject({
        OMO_COMPUTER_CONSENT_FILE: "/consent",
        OMO_COMPUTER_BACKEND: named ?? "macos",
      })
    }
  })

  test("the previous engine keeps its own place", async () => {
    const previous = join(root, "home/.omo/engines/senpi-desktop-engine", HOST)
    mkdirSync(previous, { recursive: true })
    writeFileSync(join(previous, "senpi-desktop-engine"), "previous")

    await release("5.2.0").start()

    expect(readdirSync(previous)).toEqual(["senpi-desktop-engine"])
    expect(readFileSync(join(previous, "senpi-desktop-engine"), "utf8")).toBe("previous")
  })

  test("a place that cannot be written is refused by name, and nothing starts", async () => {
    mkdirSync(join(root, "home/.omo"), { recursive: true })
    writeFileSync(join(root, "home/.omo/engines"), "in the way")
    let starts = 0

    await expect(release("5.2.0").start(() => (starts += 1))).rejects.toMatchObject({
      code: "COMPUTER_ENGINE_UNAVAILABLE",
      message: expect.stringContaining(fixed()),
    })
    expect(starts).toBe(0)
  })

  test("a file that changed since it was checked never reaches the fixed place", async () => {
    let checked = 0
    // The third check is the last look at the package before its files are copied.
    const isSigned = (path: string) => {
      if (++checked === FILES.length) writeFileSync(join(dirname(path), "omo-computer-capture-helper"), "swapped")
      return true
    }

    await expect(release("5.2.0").start(undefined, { isSigned })).rejects.toMatchObject({
      code: "COMPUTER_ENGINE_UNAVAILABLE",
      message: expect.stringContaining("omo-computer-capture-helper"),
    })
    expect(readdirSync(fixed())).toEqual(["launch.lock"])
  })

  test("a copy without the release's signature never reaches the fixed place", async () => {
    const isSigned = (path: string) => dirname(path) !== fixed()

    await expect(release("5.2.0").start(undefined, { isSigned })).rejects.toMatchObject({
      code: "COMPUTER_ENGINE_UNAVAILABLE",
      message: expect.stringContaining("signature"),
    })
    expect(readdirSync(fixed())).toEqual(["launch.lock"])
  })

  test("the SDK has started the program when its call returns, so the lock covers the start", async () => {
    const program = join(root, "true")
    copyFileSync("/usr/bin/true", program)

    const started = launchEngine({ command: program })
    rmSync(program)

    // It ran and ended without a word. A later start would have found no file.
    await expect(started).rejects.toThrow("The engine exited (code 0)")
  })
})
