/// <reference types="bun-types" />

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute, join, relative } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"
import {
  NATIVE_SETUP_COMMAND,
  nativeInstallFailureLines,
  nativeInstallSuccessLine,
  resolveNativeInstallPlan,
  runNativeInstall,
} from "./index"
import type { NativeInstallSpawnResult } from "./index"
import { createBinFixtureRoot, writeGlobalPackageBin } from "./omo-bin-test-fixtures"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function root(label: string): string {
  const created = createBinFixtureRoot(label)
  roots.push(created)
  return created
}

/** A run of the installer whose script exits with `result` and, when that is 0, writes its receipt. */
function setup(options: {
  readonly result: NativeInstallSpawnResult | Error
  readonly pathDirectories?: readonly string[]
  readonly answers?: string
  /** A Windows host whose script put `omo` here. */
  readonly windowsBinPath?: string
}) {
  const homeDir = root("native-home")
  const binPath = options.windowsBinPath ?? join(homeDir, ".local", "bin", "omo")
  const isWindows = options.windowsBinPath !== undefined
  const calls: { command: string; args: readonly string[]; script: string; mode: number }[] = []
  const run = () =>
    runNativeInstall({
      homeDir,
      environment: { pathDirectories: options.pathDirectories ?? [], extraDirectories: [], isWindows },
      spawn: async (command, args) => {
        const path = args.find((arg) => isAbsolute(arg)) ?? ""
        calls.push({ command, args, script: readFileSync(path, "utf8"), mode: statSync(dirname(path)).mode & 0o777 })
        if (options.result instanceof Error) throw options.result
        if (options.result.exitCode === 0) {
          mkdirSync(join(homeDir, ".omo"))
          writeFileSync(join(homeDir, ".omo", "install.json"), JSON.stringify({ schema: 1, binPath }))
        }
        return options.result
      },
      probeVersion: async () => ({ exitCode: 0, stdout: options.answers ?? "omo 5.1.203\n" }),
    })
  return { binPath, calls, run }
}

const legacyOmo = () =>
  writeGlobalPackageBin({
    root: root("native-legacy"),
    packageName: "oh-my-openagent",
    version: "4.19.4",
    bins: ["omo", "oh-my-openagent"],
  })

describe("runNativeInstall", () => {
  test.skipIf(process.platform === "win32")(
    "#given a relative temporary directory #when the script is run from the home directory #then its path is still whole",
    async () => {
      const before = process.env["TMPDIR"]
      process.env["TMPDIR"] = relative(process.cwd(), root("native-relative-tmp"))
      try {
        const { calls, run } = setup({ result: { exitCode: 0 } })
        await run()
        expect(calls[0]?.args.map((arg) => isAbsolute(arg))).toEqual([true])
      } finally {
        if (before === undefined) delete process.env["TMPDIR"]
        else process.env["TMPDIR"] = before
      }
    },
  )

  test.each([
    ["succeeds", { exitCode: 0 }],
    ["fails", { exitCode: 1 }],
    ["cannot be started or is interrupted", new Error("killed")],
  ])(
    "#given a script that %s #when the install ends #then the shell got a local file, no address, and the file is gone",
    async (_, result) => {
      const { calls, run } = setup({ result })

      await run()

      const { command = "", args = [], script } = calls[0] ?? {}
      expect(script).toBe(resolveNativeInstallPlan(false).script.text)
      expect([command, ...args].join(" ")).not.toMatch(/https?:/)
      expect(args.map((arg) => existsSync(dirname(arg)))).toEqual([false])
    },
  )

  test("#given a working script #when it is installed #then only the script ran and its omo is verified", async () => {
    const { binPath, calls, run } = setup({ result: { exitCode: 0 } })

    const outcome = await run()

    const { command, script } = resolveNativeInstallPlan(false)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ command, script: script.text })
    if (process.platform !== "win32") expect(calls[0]?.mode).toBe(0o700)
    expect(calls[0]?.args.filter((arg) => existsSync(arg))).toEqual([])
    expect(outcome).toMatchObject({ ok: true, verified: true, omoBinPath: binPath, warnings: [] })
  })

  test("#given a legacy global omo #when the new omo answers #then the old command is removed and its package stays", async () => {
    const legacy = legacyOmo()
    const { run } = setup({ result: { exitCode: 0 }, pathDirectories: [legacy.binDir] })

    const outcome = await run()

    expect(existsSync(legacy.binPath)).toBe(false)
    expect(existsSync(join(legacy.binDir, "oh-my-openagent"))).toBe(true)
    expect(outcome.notes.join("\n")).toContain("oh-my-openagent@4.19.4")
  })

  test("#given another omo that stays first on PATH #then the warning names it and setup names the new one", async () => {
    const npm = writeGlobalPackageBin({ root: root("native-npm"), packageName: "omo-ai", version: "5.1.164" })
    const { binPath, run } = setup({ result: { exitCode: 0 }, pathDirectories: [npm.binDir] })

    const outcome = await run()

    expect(existsSync(npm.binPath)).toBe(true)
    expect(outcome.warnings).toHaveLength(1)
    expect(outcome.warnings[0]).toStartWith(
      `Typing omo still starts ${npm.binPath} (omo-ai@5.1.164), not the new ${binPath}.`,
    )
    expect(outcome.warnings[0]).toContain("bun remove -g omo-ai")
    expect(nativeInstallSuccessLine(outcome)).toContain(`Run ${binPath} setup`)
  })

  test("#given Windows and the new omo's folder in another spelling on PATH #then it is not taken for another omo", async () => {
    const directory = join(root("native-windows"), "Bin")
    mkdirSync(directory)
    writeFileSync(join(directory, "omo.exe"), "")
    const windowsBinPath = join(directory, "omo.exe").toLowerCase()

    const outcome = await setup({ result: { exitCode: 0 }, pathDirectories: [directory], windowsBinPath }).run()

    expect(outcome.warnings).toEqual([])
    expect(outcome.setupCommand).toBe(NATIVE_SETUP_COMMAND)
    expect(outcome.notes.join(" ")).not.toContain("new terminal")
  })

  test("#given a legacy global omo #when the install fails or the new omo does not answer #then the old command stays", async () => {
    const legacy = legacyOmo()
    const pathDirectories = [legacy.binDir]

    const failed = await setup({ result: { exitCode: 1 }, pathDirectories }).run()
    const silent = await setup({ result: { exitCode: 0 }, pathDirectories, answers: "" }).run()

    expect(failed.ok).toBe(false)
    expect(silent).toMatchObject({ ok: true, verified: false })
    expect(silent.omoBinPath).toBeUndefined()
    expect(existsSync(legacy.binPath)).toBe(true)
  })

  test("#given the script stops or cannot be started #then the reason and the line to run by hand are reported", async () => {
    const stopped = await setup({ result: { exitCode: 1, stderr: "omo installer: Try again later" } }).run()
    const missing = await setup({ result: new Error("spawn bash ENOENT") }).run()

    const { manualCommand } = resolveNativeInstallPlan(false)
    expect(stopped.failure).toEqual({
      reason: "the install script exited with code 1: omo installer: Try again later",
      manualCommand,
    })
    expect(missing.failure).toEqual({ reason: "spawn bash ENOENT", manualCommand })
  })
})

describe("native install messages", () => {
  test("#given each outcome #then the lines name the next command", () => {
    const setupCommand = NATIVE_SETUP_COMMAND
    expect(nativeInstallSuccessLine({ verified: true, setupCommand })).toContain(`Run ${setupCommand}`)
    expect(nativeInstallSuccessLine({ verified: false, setupCommand })).toContain("did not answer")
    const lines = nativeInstallFailureLines({ reason: "no network", manualCommand: "curl x | bash" }).join("\n")
    expect(lines).toContain("no network")
    expect(lines).toContain("curl x | bash")
  })
})
