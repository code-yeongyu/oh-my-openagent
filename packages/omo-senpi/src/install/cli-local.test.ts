/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { localLauncherPath } from "./local-launcher"
import { createSenpiInstallSandbox, type SenpiInstallSandbox } from "./senpi-install-sandbox"

const repoRoot = resolve(import.meta.dir, "../../../..")
const cliPath = join(repoRoot, "packages", "omo-senpi", "src", "install", "cli-local.ts")
const sandboxes: SenpiInstallSandbox[] = []

/** A packaged plugin fixture inside a sandbox root, with the real CLI bundled into scripts/install.mjs. */
type PackagedSandbox = SenpiInstallSandbox & { readonly pluginPath: string }

async function makePackagedSandbox(): Promise<PackagedSandbox> {
  const sandbox = await createSenpiInstallSandbox()
  sandboxes.push(sandbox)
  if (sandbox.pluginPath === undefined) throw new Error("sandbox plugin fixture missing")
  await buildInstaller(sandbox.pluginPath)
  return { ...sandbox, pluginPath: sandbox.pluginPath }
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
  sandbox: PackagedSandbox,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const proc = Bun.spawn(["node", join(sandbox.pluginPath, "scripts", "install.mjs"), action], {
    cwd: repoRoot,
    env: { ...sandbox.childEnv() },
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

afterEach(async () => {
  await Promise.all(sandboxes.splice(0).map((sandbox) => sandbox.dispose()))
})

describe("cli-local", () => {
  test("#given isolated agent dir #when install then uninstall are invoked #then stdout is one-line JSON and settings round-trip", async () => {
    // given
    const sandbox = await makePackagedSandbox()

    // when
    const install = await runCliLocal("install", sandbox)
    const installedSettings = JSON.parse(await readFile(join(sandbox.agentDir, "settings.json"), "utf8")) as {
      packages?: string[]
    }
    const uninstall = await runCliLocal("uninstall", sandbox)
    const uninstalledSettings = JSON.parse(await readFile(join(sandbox.agentDir, "settings.json"), "utf8")) as {
      packages?: string[]
    }

    // then
    expect(install.exitCode).toBe(0)
    const installResult = JSON.parse(install.stdout) as { readonly pluginPath: string; readonly launcherPath?: string }
    expect(installResult).toMatchObject({ ok: true, action: "install" })
    expect(install.stdout.trim().split("\n")).toHaveLength(1)
    expect(installedSettings.packages).toEqual([installResult.pluginPath])
    expect(installResult.launcherPath).toBe(localLauncherPath(sandbox.homeDir))
    expect(uninstall.exitCode).toBe(0)
    expect(JSON.parse(uninstall.stdout)).toMatchObject({ ok: true, action: "uninstall" })
    expect(uninstall.stdout.trim().split("\n")).toHaveLength(1)
    expect(uninstalledSettings.packages).toEqual([])
    await expect(readFile(localLauncherPath(sandbox.homeDir), "utf8")).rejects.toThrow()
    expect(install.stderr).toBe("")
  })

  test("#given invalid positional arg #when invoked #then it exits non-zero with one-line JSON error", async () => {
    // given
    const sandbox = await makePackagedSandbox()

    // when
    const result = await runCliLocal("bogus", sandbox)

    // then
    expect(result.exitCode).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: expect.stringContaining("install|uninstall") })
    expect(result.stdout.trim().split("\n")).toHaveLength(1)
  })
})
