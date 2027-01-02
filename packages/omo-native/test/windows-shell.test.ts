import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { useShippedShell } from "../bin/lib/windows-shell.js"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

type Shape = {
  readonly env?: Record<string, string>
  readonly platform?: NodeJS.Platform
  readonly files?: readonly string[]
  readonly shellPath?: string
  readonly shipped?: "found" | "missing"
}

async function start({ env = {}, platform = "win32", files = [], shellPath, shipped = "found" }: Shape) {
  const agentDir = mkdtempSync(join(tmpdir(), "windows-shell-"))
  dirs.push(agentDir)
  const own: Record<string, string> = {
    ProgramFiles: "C:\\Program Files",
    "ProgramFiles(x86)": "C:\\Program Files (x86)",
    OMO_CODING_AGENT_DIR: agentDir,
    ...env,
  }
  const asked: string[] = []
  let loaded = 0
  await useShippedShell(
    async () => {
      loaded += 1
      return {
        SettingsManager: {
          create: (cwd: string, dir: string) => {
            asked.push(cwd, dir)
            return { getShellPath: () => shellPath }
          },
        },
        locateBundledWindowsShell: async () => ({ kind: shipped }),
      }
    },
    { env: own, platform, isFile: (path: string) => files.includes(path), cwd: "C:\\work" },
  )
  return { chosen: own.SENPI_WINDOWS_SHELL, loaded, asked, agentDir }
}

describe("the shell omo uses on Windows", () => {
  test("#given no Git for Windows #when omo starts #then the engine uses the shell omo ships", async () => {
    const { chosen, asked, agentDir } = await start({})
    expect(chosen).toBe("bundled")
    expect(asked).toEqual(["C:\\work", agentDir])
  })

  test.each(["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files (x86)\\Git\\bin\\bash.exe"])(
    "#given Git for Windows at %s #when omo starts #then nothing is set and the engine isn't asked",
    async (bash) => {
      expect(await start({ files: [bash] })).toMatchObject({ chosen: undefined, loaded: 0 })
    },
  )

  test.each(["auto", "installed", "bundled"])(
    "#given the person set SENPI_WINDOWS_SHELL to %s #when omo starts #then it stays",
    async (mode) => {
      expect(await start({ env: { SENPI_WINDOWS_SHELL: mode } })).toMatchObject({ chosen: mode, loaded: 0 })
    },
  )

  test("#given the person named a bash in SENPI_GIT_BASH_PATH #when omo starts #then nothing is set", async () => {
    expect(await start({ env: { SENPI_GIT_BASH_PATH: "D:\\bash.exe" } })).toMatchObject({
      chosen: undefined,
      loaded: 0,
    })
  })

  test("#given a shellPath in the settings #when omo starts #then nothing is set", async () => {
    expect((await start({ shellPath: "D:\\tools\\bash.exe" })).chosen).toBeUndefined()
  })

  test("#given the shipped shell can't be used #when omo starts #then nothing is set", async () => {
    expect((await start({ shipped: "missing" })).chosen).toBeUndefined()
  })

  test.each(["linux", "darwin"] as const)(
    "#given %s #when omo starts #then nothing is asked or set",
    async (platform) => {
      expect(await start({ platform })).toMatchObject({ chosen: undefined, loaded: 0 })
    },
  )
})
