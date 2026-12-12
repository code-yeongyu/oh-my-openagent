/// <reference path="../../../../bun-test.d.ts" />
/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  pinWindowsPowerShellInHooks,
  SHIPPED_WINDOWS_POWERSHELL,
  windowsPowerShellPath,
} from "./codex-windows-powershell"

const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

const DISPATCH_TAIL =
  ' -NoProfile -File "${PLUGIN_ROOT}\\components\\bootstrap\\scripts\\node-dispatch.ps1" a\\cli.js hook stop'

async function pluginRootWithHook(): Promise<{ readonly hookPath: string; readonly pluginRoot: string }> {
  const pluginRoot = await mkdtemp(join(tmpdir(), "omo-codex-powershell-"))
  roots.push(pluginRoot)
  await mkdir(join(pluginRoot, ".codex-plugin"), { recursive: true })
  await mkdir(join(pluginRoot, "hooks"), { recursive: true })
  await writeFile(join(pluginRoot, ".codex-plugin", "plugin.json"), JSON.stringify({ hooks: ["./hooks/stop.json"] }))
  const hookPath = join(pluginRoot, "hooks", "stop.json")
  const handler = {
    type: "command",
    command: "node a/cli.js hook stop",
    commandWindows: `${SHIPPED_WINDOWS_POWERSHELL}${DISPATCH_TAIL}`,
  }
  await writeFile(hookPath, JSON.stringify({ hooks: { Stop: [{ hooks: [handler] }] } }))
  return { hookPath, pluginRoot }
}

async function commandWindows(hookPath: string): Promise<unknown> {
  return JSON.parse(await readFile(hookPath, "utf8")).hooks.Stop[0].hooks[0].commandWindows
}

describe("windowsPowerShellPath", () => {
  test.each([
    ["SystemRoot", { SystemRoot: "D:\\Win" }, "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"],
    [
      "SYSTEMROOT with a trailing separator",
      { SYSTEMROOT: "E:\\OS\\" },
      "E:\\OS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ],
    [
      "windir when SystemRoot is absent",
      { windir: "F:\\Windows" },
      "F:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ],
    [
      "windir when SystemRoot holds a space",
      { SystemRoot: "D:\\My Win", windir: "F:\\Windows" },
      "F:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ],
    ["the shipped path for a relative root", { SystemRoot: "Windows" }, SHIPPED_WINDOWS_POWERSHELL],
    ["the shipped path for a root with a shell metacharacter", { SystemRoot: "D:\\a&b" }, SHIPPED_WINDOWS_POWERSHELL],
    ["the shipped path without either variable", {}, SHIPPED_WINDOWS_POWERSHELL],
  ])("#given %s #when resolving #then names that absolute PowerShell", (_label, env, expected) => {
    expect(windowsPowerShellPath(env)).toBe(expected)
  })
})

describe("pinWindowsPowerShellInHooks", () => {
  test("#given a Windows install with another system root #when pinning #then commandWindows starts with that root's PowerShell", async () => {
    // given
    const { hookPath, pluginRoot } = await pluginRootWithHook()

    // when
    await pinWindowsPowerShellInHooks({ env: { SystemRoot: "D:\\Win" }, platform: "win32", pluginRoot })

    // then
    expect(await commandWindows(hookPath)).toBe(
      `D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe${DISPATCH_TAIL}`,
    )
  })

  test.each([
    ["a non-Windows install", "linux", { SystemRoot: "D:\\Win" }],
    ["the default root in another case", "win32", { SystemRoot: "C:\\WINDOWS" }],
  ] as const)("#given %s #when pinning #then the shipped launcher is kept", async (_label, platform, env) => {
    // given
    const { hookPath, pluginRoot } = await pluginRootWithHook()

    // when
    await pinWindowsPowerShellInHooks({ env, platform, pluginRoot })

    // then
    expect(await commandWindows(hookPath)).toBe(`${SHIPPED_WINDOWS_POWERSHELL}${DISPATCH_TAIL}`)
  })
})
