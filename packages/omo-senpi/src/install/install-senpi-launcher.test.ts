/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { runSenpiInstaller, runSenpiUninstaller } from "./install-senpi"
import { localLauncherPath } from "./local-launcher"
import { createSenpiInstallSandbox, type SenpiInstallSandbox } from "./senpi-install-sandbox"

const sandboxes: SenpiInstallSandbox[] = []

async function makeSandbox(): Promise<SenpiInstallSandbox> {
  const sandbox = await createSenpiInstallSandbox()
  sandboxes.push(sandbox)
  return sandbox
}

async function readSettings(agentDir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>
}

afterEach(async () => {
  await Promise.all(sandboxes.splice(0).map((sandbox) => sandbox.dispose()))
})

describe("runSenpiInstaller local launcher", () => {
  test("#given a sandbox home #when installing #then the launcher is written under that home and reported", async () => {
    // given
    const sandbox = await makeSandbox()
    const { homeDir } = sandbox

    // when
    const result = await runSenpiInstaller(sandbox.installerOptions())

    // then
    expect(result.launcherPath).toBe(localLauncherPath(homeDir))
    expect(await readFile(localLauncherPath(homeDir), "utf8")).toContain("omo-local-launcher")
  })

  test("#given a foreign omo launcher #when installing #then the plugin is registered and the launcher is left untouched", async () => {
    // given
    const sandbox = await makeSandbox()
    const { agentDir, homeDir } = sandbox
    const pluginPath = sandbox.pluginPath
    if (pluginPath === undefined) throw new Error("sandbox plugin fixture missing")
    const foreignLauncher = "#!/bin/sh\necho foreign\n"
    await mkdir(join(homeDir, ".local", "bin"), { recursive: true })
    await writeFile(localLauncherPath(homeDir), foreignLauncher)
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }))

    // when
    const result = await runSenpiInstaller(sandbox.installerOptions())

    // then
    expect(result.launcherPath).toBeUndefined()
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me", pluginPath] })
    expect(await readFile(localLauncherPath(homeDir), "utf8")).toBe(foreignLauncher)
  })

  test("#given an installed launcher #when uninstalling #then the launcher under that home is removed", async () => {
    // given
    const sandbox = await makeSandbox()
    const { homeDir } = sandbox
    const pluginPath = sandbox.pluginPath
    if (pluginPath === undefined) throw new Error("sandbox plugin fixture missing")
    await runSenpiInstaller(sandbox.installerOptions())

    // when
    await runSenpiUninstaller(sandbox.uninstallerOptions())

    // then
    await expect(readFile(localLauncherPath(homeDir), "utf8")).rejects.toThrow()
  })
})
