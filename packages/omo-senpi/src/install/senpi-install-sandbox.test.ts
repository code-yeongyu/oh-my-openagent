/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runSenpiInstaller } from "./install-senpi"
import { localLauncherPath } from "./local-launcher"
import {
  createSenpiInstallSandbox,
  SenpiInstallSandboxError,
  type SenpiInstallSandbox,
} from "./senpi-install-sandbox"

const sandboxes: SenpiInstallSandbox[] = []
const outsideRoots: string[] = []

async function makeSandbox(options?: Parameters<typeof createSenpiInstallSandbox>[0]): Promise<SenpiInstallSandbox> {
  const sandbox = await createSenpiInstallSandbox(options)
  sandboxes.push(sandbox)
  return sandbox
}

async function makeOutsideRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  outsideRoots.push(root)
  return root
}

/** Captures the sandbox refusal a build attempt raises; any other error propagates. */
function captureRefusal(build: () => unknown): SenpiInstallSandboxError | undefined {
  try {
    build()
  } catch (error) {
    if (error instanceof SenpiInstallSandboxError) return error
    throw error
  }
  return undefined
}

/** Full recursive listing of files and directories under a root, as the sentinel baseline. */
async function treeListing(root: string): Promise<readonly string[]> {
  const entries: string[] = []
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory)) {
      const path = join(directory, entry)
      entries.push(path)
      if ((await stat(path)).isDirectory()) await walk(path)
    }
  }
  await walk(root)
  return entries.sort()
}

afterEach(async () => {
  await Promise.all([
    ...sandboxes.splice(0).map((sandbox) => sandbox.dispose()),
    ...outsideRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  ])
})

describe("senpi install sandbox", () => {
  describe("#given a deliberately unisolated context", () => {
    test("#given an env override with no HOME #when building install options #then it refuses the home fallback before any write lands in the unisolated tree", async () => {
      // The plugin fixture keeps the build refusal out of reach, so only the home escape can fire.
      const sandbox = await makeSandbox()
      const outside = await makeOutsideRoot("omo-senpi-sandbox-outside-")
      const outsideAgentDir = join(outside, "agent")
      await mkdir(join(outsideAgentDir), { recursive: true })
      await writeFile(join(outsideAgentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }))
      await mkdir(join(outside, "home", ".local", "bin"), { recursive: true })
      const treeBefore = await treeListing(outside)
      const settingsBefore = await readFile(join(outsideAgentDir, "settings.json"), "utf8")

      const refusal = captureRefusal(() =>
        sandbox.installerOptions({ env: { SENPI_CODING_AGENT_DIR: outsideAgentDir } }),
      )

      expect(refusal?.label).toBe("home directory")
      expect(await treeListing(outside)).toEqual(treeBefore)
      expect(await readFile(join(outsideAgentDir, "settings.json"), "utf8")).toBe(settingsBefore)
    })

    test("#given a home directory outside the root #when building install options #then it refuses that home", async () => {
      const sandbox = await makeSandbox()
      const outside = await makeOutsideRoot("omo-senpi-sandbox-outside-home-")

      const refusal = captureRefusal(() => sandbox.installerOptions({ homeDir: outside }))

      expect(refusal?.label).toBe("home directory")
      expect(refusal?.path).toBe(outside)
    })

    test("#given an agent directory outside the root #when building uninstall options #then it refuses that agent dir", async () => {
      const sandbox = await makeSandbox({ pluginFixture: false })
      const outside = await makeOutsideRoot("omo-senpi-sandbox-outside-agent-")

      const refusal = captureRefusal(() => sandbox.uninstallerOptions({ agentDir: outside }))

      expect(refusal?.label).toBe("agent directory")
      expect(refusal?.path).toBe(outside)
    })

    test("#given no plugin path and no build stub #when building install options #then it refuses the real build the installer would run", async () => {
      const sandbox = await makeSandbox({ pluginFixture: false })

      const refusal = captureRefusal(() => sandbox.installerOptions())

      expect(refusal?.label).toBe("build command")
    })
  })

  describe("#given a sandboxed install", () => {
    test("#when resolving the child launcher environment #then every writable fallback lands inside the root", async () => {
      const sandbox = await makeSandbox({ pluginFixture: false })
      const env = sandbox.childEnv()

      for (const name of ["HOME", "USERPROFILE", "OMO_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"]) {
        const value = env[name]
        if (value === undefined) throw new Error(`childEnv is missing ${name}`)
        expect(value.startsWith(sandbox.root)).toBe(true)
      }
      expect(localLauncherPath(env.HOME ?? "")).toContain(sandbox.root)
    })

    test("#when installing through plain installer options #then settings and launcher land inside the root", async () => {
      const sandbox = await makeSandbox()
      const pluginPath = sandbox.pluginPath
      if (pluginPath === undefined) throw new Error("sandbox plugin fixture missing")

      const result = await runSenpiInstaller(sandbox.installerOptions())

      expect(result.launcherPath).toBe(localLauncherPath(sandbox.homeDir))
      expect(existsSync(localLauncherPath(sandbox.homeDir))).toBe(true)
      const settings = JSON.parse(await readFile(join(sandbox.agentDir, "settings.json"), "utf8")) as {
        packages?: unknown
      }
      expect(settings.packages).toEqual([pluginPath])
    })
  })
})
