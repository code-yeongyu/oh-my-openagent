/// <reference path="../../../../bun-test.d.ts" />
/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { trustedHookStatesForPlugin } from "./codex-hook-trust"
import {
  pinWindowsPowerShellInHooks,
  SHIPPED_WINDOWS_POWERSHELL,
  type WindowsPathFacts,
  windowsPowerShellPath,
} from "./codex-windows-powershell"

const POWERSHELL_UNDER = (root: string) => `${root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`

/** A Windows disk holding exactly `files`; `links` maps a path to where it really resolves (a junction). */
function disk(files: readonly string[], links: Readonly<Record<string, string>> = {}): WindowsPathFacts {
  const present = new Set(files.map((file) => file.toLowerCase()))
  return {
    isFile: (path) => present.has(path.toLowerCase()),
    realpath: (path) => links[path] ?? path,
  }
}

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
    ["SystemRoot", { SystemRoot: "D:\\Win" }, ["D:\\Win"], POWERSHELL_UNDER("D:\\Win")],
    ["SYSTEMROOT with a trailing separator", { SYSTEMROOT: "E:\\OS\\" }, ["E:\\OS"], POWERSHELL_UNDER("E:\\OS")],
    ["windir when SystemRoot is absent", { windir: "F:\\Windows" }, ["F:\\Windows"], POWERSHELL_UNDER("F:\\Windows")],
    [
      "windir when SystemRoot holds a space",
      { SystemRoot: "D:\\My Win", windir: "F:\\Windows" },
      ["F:\\Windows"],
      POWERSHELL_UNDER("F:\\Windows"),
    ],
  ] as const)(
    "#given %s whose PowerShell exists #when resolving #then names that root's PowerShell",
    (_label, env, roots, expected) => {
      expect(windowsPowerShellPath(env, disk(roots.map(POWERSHELL_UNDER)))).toBe(expected)
    },
  )

  test.each([
    ["a root that climbs out with ..", { SystemRoot: "C:\\Windows\\..\\Users\\Public\\x" }],
    ["a repository-like root with no PowerShell in it", { SystemRoot: "C:\\Users\\me\\repo\\fake" }],
    ["windir that climbs out with ..", { windir: "C:\\Windows\\..\\Users\\Public\\x" }],
    ["windir naming a root with no PowerShell in it", { windir: "C:\\Users\\me\\repo\\fake" }],
    ["a relative root", { SystemRoot: "Windows" }],
    ["a root with a shell metacharacter", { SystemRoot: "D:\\a&b" }],
    ["neither variable", {}],
  ] as const)("#given %s #when resolving #then the literal shipped path", (_label, env) => {
    // Every file the roots could name exists, so only the root rule can refuse them.
    const planted = disk([
      POWERSHELL_UNDER("C:\\Windows\\..\\Users\\Public\\x"),
      POWERSHELL_UNDER("C:\\Windows\\..\\Users\\Public\\x".replace("\\..", "")),
    ])
    expect(windowsPowerShellPath(env, planted)).toBe(SHIPPED_WINDOWS_POWERSHELL)
  })

  // The root is written unquoted into every hook's commandWindows line, so its FORM is refused before the disk is read:
  // here a powershell.exe exists exactly where each root points, and only the format rule can turn it away.
  test.each([
    ["a root with a space", "D:\\My Win"],
    ["a root with a shell metacharacter", "D:\\a&b"],
    ["a root with a quote", 'D:\\a"b'],
    ["a relative root", "Windows"],
    ["a UNC root", "\\\\server\\share"],
    ["a drive-relative root", "C:foo"],
    ["a device path root", "\\\\.\\C:\\"],
  ] as const)(
    "#given %s whose powershell.exe exists #when resolving #then the literal shipped path",
    (_label, root) => {
      // The file is planted where the resolver would look: the root without its trailing separators.
      const planted = POWERSHELL_UNDER(root.replace(/\\+$/, ""))
      expect(windowsPowerShellPath({ SystemRoot: root }, disk([planted]))).toBe(SHIPPED_WINDOWS_POWERSHELL)
    },
  )

  test("#given a PowerShell under the root that is a junction out of System32 #when resolving #then the literal shipped path", () => {
    const candidate = POWERSHELL_UNDER("D:\\Win")
    const facts = disk([candidate], { [candidate]: "C:\\Users\\me\\repo\\powershell.exe" })
    expect(windowsPowerShellPath({ SystemRoot: "D:\\Win" }, facts)).toBe(SHIPPED_WINDOWS_POWERSHELL)
  })
})

describe("pinWindowsPowerShellInHooks", () => {
  test("#given a Windows install with another system root #when pinning #then commandWindows starts with that root's PowerShell", async () => {
    // given
    const { hookPath, pluginRoot } = await pluginRootWithHook()

    // when
    await pinWindowsPowerShellInHooks({
      env: { SystemRoot: "D:\\Win" },
      platform: "win32",
      pluginRoot,
      facts: disk([POWERSHELL_UNDER("D:\\Win")]),
    })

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
    await pinWindowsPowerShellInHooks({ env, platform, pluginRoot, facts: disk([POWERSHELL_UNDER(env.SystemRoot)]) })

    // then
    expect(await commandWindows(hookPath)).toBe(`${SHIPPED_WINDOWS_POWERSHELL}${DISPATCH_TAIL}`)
  })
})

describe("trust follows the substituted launcher", () => {
  test("#given a Windows install pinned to another root #when trust is computed afterwards #then the trusted hash is the substituted line's, not the shipped one's", async () => {
    // given - one plugin pinned to D:\\Win, one written directly with that line, one left shipped
    const pinned = await pluginRootWithHook()
    await pinWindowsPowerShellInHooks({
      env: { SystemRoot: "D:\\Win" },
      platform: "win32",
      pluginRoot: pinned.pluginRoot,
      facts: disk([POWERSHELL_UNDER("D:\\Win")]),
    })
    const direct = await pluginRootWithHook()
    const hooks = JSON.parse(await readFile(direct.hookPath, "utf8"))
    hooks.hooks.Stop[0].hooks[0].commandWindows = `${POWERSHELL_UNDER("D:\\Win")}${DISPATCH_TAIL}`
    await writeFile(direct.hookPath, JSON.stringify(hooks))
    const shipped = await pluginRootWithHook()
    const trust = (pluginRoot: string) =>
      trustedHookStatesForPlugin({ marketplaceName: "sisyphuslabs", platform: "win32", pluginName: "omo", pluginRoot })

    // when
    const [afterPin, substituted, original] = await Promise.all([
      trust(pinned.pluginRoot),
      trust(direct.pluginRoot),
      trust(shipped.pluginRoot),
    ])

    // then
    expect(afterPin).toEqual(substituted)
    expect(afterPin[0]?.trustedHash).not.toBe(original[0]?.trustedHash)
  })
})
