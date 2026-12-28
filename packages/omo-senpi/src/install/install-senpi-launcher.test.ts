/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { runSenpiInstaller, runSenpiUninstaller } from "./install-senpi"
import { useInstallSandboxes } from "./install-test-fixture"
import { localLauncherPath } from "./local-launcher"

const repoRoot = resolve(import.meta.dir, "../../../..")
const newSandbox = useInstallSandboxes()

async function readSettings(agentDir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>
}

describe("runSenpiInstaller local launcher", () => {
  test("#given a sandbox home #when installing #then the launcher is written under that home and reported", async () => {
    // given
    const sandbox = newSandbox()
    const { homeDir } = sandbox
    const pluginPath = await sandbox.pluginFixture()

    // when
    const result = await runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    expect(result.launcherPath).toBe(localLauncherPath(homeDir))
    expect(await readFile(localLauncherPath(homeDir), "utf8")).toContain("omo-local-launcher")
  })

  test("#given a foreign omo launcher #when installing #then the plugin is registered and the launcher is left untouched", async () => {
    // given
    const sandbox = newSandbox()
    const { agentDir, homeDir } = sandbox
    const pluginPath = await sandbox.pluginFixture()
    const foreignLauncher = "#!/bin/sh\necho foreign\n"
    await mkdir(join(homeDir, ".local", "bin"), { recursive: true })
    await writeFile(localLauncherPath(homeDir), foreignLauncher)
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }))

    // when
    const result = await runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    expect(result.launcherPath).toBeUndefined()
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me", pluginPath] })
    expect(await readFile(localLauncherPath(homeDir), "utf8")).toBe(foreignLauncher)
  })

  test("#given an installed launcher #when uninstalling #then the launcher under that home is removed", async () => {
    // given
    const sandbox = newSandbox()
    const { homeDir } = sandbox
    const pluginPath = await sandbox.pluginFixture()
    await runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // when
    await runSenpiUninstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    await expect(readFile(localLauncherPath(homeDir), "utf8")).rejects.toThrow()
  })
})
