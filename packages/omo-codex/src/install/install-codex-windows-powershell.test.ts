/// <reference path="../../../../bun-test.d.ts" />
/// <reference types="bun-types" />

import { afterEach, expect, setDefaultTimeout, test } from "bun:test"
import { readFile, rm } from "node:fs/promises"
import { trustedHookStatesForPlugin } from "./codex-hook-trust"
import { SHIPPED_WINDOWS_POWERSHELL } from "./codex-windows-powershell"
import { runCodexInstaller } from "./install-codex"
import { createRepoWithGitBashHooksFixture } from "./install-codex-test-fixtures"
import { createCodexInstallSandbox, disposeCodexInstallSandboxes } from "../../scripts/codex-install-sandbox"

setDefaultTimeout(process.platform === "win32" ? 30_000 : 5_000)
afterEach(disposeCodexInstallSandboxes)

const ROOT_POWERSHELL = "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"

test("#given a Windows install on another system root #when the installer finishes #then config.toml trusts the hooks as they were rewritten, not as shipped", async () => {
  // given
  const repoRoot = await createRepoWithGitBashHooksFixture(process.cwd())
  const sandbox = createCodexInstallSandbox("windows-powershell-trust")
  try {
    // when
    const result = await runCodexInstaller(
      sandbox.options({
        repoRoot,
        platform: "win32",
        env: { SystemRoot: "D:\\Win" },
        windowsPathFacts: { isFile: (path) => path === ROOT_POWERSHELL, realpath: (path) => path },
        astGrepInstaller: async () => ({ kind: "skipped" as const, reason: "test" }),
        gitBashResolver: () => ({
          found: true,
          path: "C:\\Program Files\\Git\\bin\\bash.exe",
          source: "program-files",
        }),
        runCommand: async () => undefined,
      }),
    )

    // then - the hooks on disk carry the substituted launcher, and every trusted hash in config.toml is theirs
    const pluginRoot = result.installed[0]?.path ?? ""
    const states = await trustedHookStatesForPlugin({
      marketplaceName: "sisyphuslabs",
      platform: "win32",
      pluginName: "omo",
      pluginRoot,
    })
    const config = await readFile(result.configPath, "utf8")
    const plugin = JSON.parse(await readFile(`${pluginRoot}/.codex-plugin/plugin.json`, "utf8"))
    const hookFile = await readFile(`${pluginRoot}/${[plugin.hooks].flat()[0]}`, "utf8")
    expect(hookFile).toContain(JSON.stringify(ROOT_POWERSHELL).slice(1, -1))
    expect(hookFile).not.toContain(JSON.stringify(`${SHIPPED_WINDOWS_POWERSHELL} `).slice(1, -1))
    expect(states.length).toBeGreaterThan(0)
    for (const state of states) expect(config).toContain(`trusted_hash = ${JSON.stringify(state.trustedHash)}`)
  } finally {
    await rm(repoRoot, { recursive: true, force: true })
  }
})
