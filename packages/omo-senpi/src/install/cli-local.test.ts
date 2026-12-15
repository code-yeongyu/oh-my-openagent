/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { type InstallSandbox, useInstallSandboxes } from "./install-test-fixture"

const repoRoot = resolve(import.meta.dir, "../../../..")
const cliPath = join(repoRoot, "packages", "omo-senpi", "src", "install", "cli-local.ts")
const newSandbox = useInstallSandboxes()

// The packed plugin is the shared fixture with this checkout's installer built into it.
async function makePackagedPlugin(sandbox: InstallSandbox): Promise<string> {
  const pluginPath = await sandbox.pluginFixture()
  await buildInstaller(pluginPath)
  return pluginPath
}

async function buildInstaller(pluginPath: string): Promise<void> {
  await mkdir(join(pluginPath, "scripts"), { recursive: true })
  const proc = Bun.spawn(
    [
      "bun",
      "build",
      cliPath,
      "--target",
      "node",
      "--format",
      "esm",
      "--outfile",
      join(pluginPath, "scripts", "install.mjs"),
    ],
    {
      cwd: repoRoot,
      stdout: "pipe",
      stderr: "pipe",
    },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) throw new Error(`installer build failed: ${stdout}${stderr}`)
}

async function runCliLocal(
  action: string,
  sandbox: InstallSandbox,
  pluginPath: string,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const proc = Bun.spawn(["node", join(pluginPath, "scripts", "install.mjs"), action], {
    cwd: repoRoot,
    env: sandbox.spawnEnv(),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

describe("cli-local", () => {
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES"]) {
    test(`rejects a packaged browser runtime missing ${name} without changing settings (#12928)`, async () => {
      const sandbox = newSandbox()
      const pluginPath = await makePackagedPlugin(sandbox)
      await rm(join(pluginPath, "skills", "browser", "runtime", "omowright", name))
      const settingsPath = join(sandbox.agentDir, "settings.json")
      await writeFile(settingsPath, '{"theme":"keep"}')

      const install = await runCliLocal("install", sandbox, pluginPath)

      expect(install.exitCode).toBe(1)
      expect(JSON.parse(install.stdout)).toMatchObject({
        ok: false,
        error: expect.stringContaining("missing required runtime artifacts"),
      })
      expect(await readFile(settingsPath, "utf8")).toBe('{"theme":"keep"}')
    })
  }

  test("#given isolated agent dir #when install then uninstall are invoked #then stdout is one-line JSON and settings round-trip", async () => {
    // given
    const sandbox = newSandbox()
    const { agentDir, homeDir } = sandbox
    const pluginPath = await makePackagedPlugin(sandbox)

    // when
    const install = await runCliLocal("install", sandbox, pluginPath)
    const installedSettings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as {
      packages?: string[]
    }
    const uninstall = await runCliLocal("uninstall", sandbox, pluginPath)
    const uninstalledSettings = JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as {
      packages?: string[]
    }

    // then
    expect(install.exitCode).toBe(0)
    const installResult = JSON.parse(install.stdout) as { readonly pluginPath: string; readonly launcherPath?: string }
    expect(installResult).toMatchObject({ ok: true, action: "install" })
    expect(install.stdout.trim().split("\n")).toHaveLength(1)
    expect(installedSettings.packages).toEqual([installResult.pluginPath])
    expect(installResult.launcherPath).toBe(join(homeDir, ".local", "bin", "omo"))
    expect(uninstall.exitCode).toBe(0)
    expect(JSON.parse(uninstall.stdout)).toMatchObject({ ok: true, action: "uninstall" })
    expect(uninstall.stdout.trim().split("\n")).toHaveLength(1)
    expect(uninstalledSettings.packages).toEqual([])
    await expect(readFile(join(homeDir, ".local", "bin", "omo"), "utf8")).rejects.toThrow()
    expect(install.stderr).toBe("")
  })

  test("#given invalid positional arg #when invoked #then it exits non-zero with one-line JSON error", async () => {
    // given
    const sandbox = newSandbox()
    const pluginPath = await makePackagedPlugin(sandbox)

    // when
    const result = await runCliLocal("bogus", sandbox, pluginPath)

    // then
    expect(result.exitCode).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("install|uninstall") })
    expect(result.stdout.trim().split("\n")).toHaveLength(1)
  })
})
