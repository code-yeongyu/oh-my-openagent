/// <reference types="bun-types" />

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir, userInfo } from "node:os"
import { join, relative, resolve } from "node:path"
import { existsSync, statSync } from "node:fs"
import {
  assertInsideSandbox,
  createInstallSandbox,
  createPluginFixture,
  type InstallSandbox,
  writeFixtureFile,
} from "./install-test-fixture"
import { localLauncherPath } from "./local-launcher"

const repoRoot = resolve(import.meta.dir, "../../../..")
const tempDirs: string[] = []

// Every install below runs in a sandbox (#13192, #13253): home, XDG dirs and agent dirs live under its temp root, and it
// refuses an install whose launcher or settings path would land outside. The user's own launcher (passwd home, not
// HOME) must be byte-for-byte where it was after the last case.
let sandbox: InstallSandbox
const realLauncher = localLauncherPath(userInfo().homedir)
const launcherStamp = (): string =>
  existsSync(realLauncher) ? `${statSync(realLauncher).size}:${statSync(realLauncher).mtimeMs}` : "absent"
let launcherBefore = ""

beforeAll(() => {
  launcherBefore = launcherStamp()
})
afterAll(() => {
  expect(launcherStamp(), `the real launcher at ${realLauncher} changed`).toBe(launcherBefore)
})
beforeEach(async () => {
  sandbox = await createInstallSandbox()
})
afterEach(async () => {
  await sandbox.dispose()
})

async function makeAgentDir(): Promise<string> {
  return sandbox.tempDir("omo-senpi-install-test-")
}

async function readSettings(agentDir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>
}

async function backupFiles(agentDir: string): Promise<readonly string[]> {
  return (await readdir(agentDir)).filter((entry) => entry.startsWith("settings.json.") && entry.endsWith(".backup"))
}

async function makePluginFixture(options?: { readonly runtime?: boolean }): Promise<string> {
  const pluginPath = await createPluginFixture(options)
  tempDirs.push(pluginPath)
  return pluginPath
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("install sandbox", () => {
  test("#given a context whose home is outside the sandbox #when installing #then it refuses before any write", async () => {
    const outside = await mkdtemp(join(tmpdir(), "omo-senpi-outside-home-"))
    tempDirs.push(outside)
    const pluginPath = await makePluginFixture()
    expect(() => sandbox.install({ homeDir: outside, repoRoot, pluginPath })).toThrow("outside")
    expect(existsSync(localLauncherPath(outside))).toBe(false)
  })

  test("#given a context with no home at all #when checked #then it refuses (the installer would fall back to the real home)", () => {
    expect(() => assertInsideSandbox(sandbox.root, { env: { SENPI_CODING_AGENT_DIR: sandbox.agentDir } })).toThrow(
      "no home",
    )
  })

  test("#given a context whose agent dir is outside the sandbox #when checked #then it refuses", () => {
    expect(() =>
      assertInsideSandbox(sandbox.root, { homeDir: sandbox.home, env: { SENPI_CODING_AGENT_DIR: tmpdir() } }),
    ).toThrow("settings path")
  })
})

describe("runSenpiInstaller", () => {
  test("#given temp SENPI_CODING_AGENT_DIR #when installing twice #then it writes one absolute plugin package entry and creates backups", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    const homeDir = await makeAgentDir()
    const env = { HOME: homeDir, SENPI_CODING_AGENT_DIR: agentDir }

    // when
    const first = await sandbox.install({ env, repoRoot, pluginPath })
    const second = await sandbox.install({ env, repoRoot, pluginPath })

    // then
    const settings = await readSettings(agentDir)
    expect(first.agentDir).toBe(agentDir)
    expect(second.pluginPath).toBe(pluginPath)
    expect(settings.packages).toEqual([pluginPath])
    expect(await backupFiles(agentDir)).toHaveLength(2)
  })

  test("#given existing user settings #when installing #then unrelated values are preserved and package entries are deduped", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    const homeDir = await makeAgentDir()
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        theme: "dark",
        packages: ["keep-me", "keep-me", pluginPath],
        nested: { enabled: true },
      }),
    )

    // when
    await sandbox.install({ env: { HOME: homeDir, SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

    // then
    const settings = await readSettings(agentDir)
    expect(settings.theme).toBe("dark")
    expect(settings.nested).toEqual({ enabled: true })
    expect(settings.packages).toEqual(["keep-me", pluginPath])
    expect(await backupFiles(agentDir)).toHaveLength(1)
  })

  test("#given legacy goal and webfetch packages #when installing #then builtin-shadowing entries are removed", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    const legacyGoal = join(repoRoot, "packages", "pi-goal")
    const legacyWebfetch = join(repoRoot, "packages", "pi-webfetch")
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: ["keep-me", relative(agentDir, legacyGoal), legacyWebfetch, pluginPath],
      }),
    )

    // when
    await sandbox.install({
      env: { HOME: await makeAgentDir(), SENPI_CODING_AGENT_DIR: agentDir },
      repoRoot,
      pluginPath,
    })

    // then
    const settings = await readSettings(agentDir)
    expect(settings.packages).toEqual(["keep-me", pluginPath])
  })

  test("#given a Windows packed runtime with a POSIX manifest mode #when installing #then matching content passes integrity", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    const runtimeEntry = join(pluginPath, "runtime", "ast-grep-mcp", "cli.js")
    await chmod(runtimeEntry, 0o700)

    // when
    const result = await sandbox.install({
      env: { HOME: await makeAgentDir(), SENPI_CODING_AGENT_DIR: agentDir },
      repoRoot,
      pluginPath,
      platform: "win32",
    })

    // then
    expect(result.ok).toBe(true)
    expect(await readSettings(agentDir)).toEqual({ packages: [pluginPath] })
  })

  test("#given a POSIX packed runtime with a mismatched manifest mode #when installing #then integrity fails", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    const runtimeEntry = join(pluginPath, "runtime", "ast-grep-mcp", "cli.js")
    await chmod(runtimeEntry, 0o700)

    // when
    const install = sandbox.install({
      env: { SENPI_CODING_AGENT_DIR: agentDir },
      repoRoot,
      pluginPath,
      platform: "linux",
    })

    // then
    await expect(install).rejects.toThrow("mode mismatch: manifest=493 actual=")
  })

  test("#given packed ast-grep runtime differs from its manifest #when installing #then integrity failure leaves settings unchanged", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    const runtimeEntry = join(pluginPath, "runtime", "ast-grep-mcp", "cli.js")
    const original = await readFile(runtimeEntry)
    await writeFixtureFile(
      join(pluginPath, "runtime", "ast-grep-mcp", "manifest.json"),
      `${JSON.stringify(
        {
          sha256: createHash("sha256").update(original).digest("hex"),
          mode: 0o755,
          stagedAtUtc: "2026-08-03T00:00:00.000Z",
        },
        null,
        2,
      )}\n`,
    )
    await writeFile(runtimeEntry, "#!/usr/bin/env node\nthrow new Error('corrupted runtime')\n", "utf8")
    await chmod(runtimeEntry, 0o755)
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = sandbox.install({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

    // then
    await expect(install).rejects.toThrow("ast-grep MCP runtime integrity error")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  test("#given packed ast-grep runtime missing its manifest #when installing #then integrity failure leaves settings unchanged", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    await rm(join(pluginPath, "runtime", "ast-grep-mcp", "manifest.json"))
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = sandbox.install({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

    // then
    await expect(install).rejects.toThrow("ast-grep MCP runtime integrity error")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  test("#given a packed plugin missing the run supervisor #when installing #then artifact validation fails before settings change", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    await rm(join(pluginPath, "extensions", "memory-run-supervisor.mjs"))
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = sandbox.install({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

    // then
    await expect(install).rejects.toThrow("missing required runtime artifacts")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  // Installer contract (#13192): these sidecars are loaded by path at runtime, so a payload without one installs and
  // then fails the first time the feature runs; the installer refuses it instead.
  test.each(["omo-side-panel.js", "omo-onboarding-scan.js", "omo-init-deep-advisor.js"])(
    "#given a packed plugin missing the by-path sidecar %s #when installing #then it fails naming it before settings change",
    async (sidecar) => {
      // given
      const agentDir = await makeAgentDir()
      const pluginPath = await makePluginFixture()
      await rm(join(pluginPath, "extensions", sidecar))
      await mkdir(agentDir, { recursive: true })
      await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

      // when
      const install = sandbox.install({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

      // then
      await expect(install).rejects.toThrow(join("extensions", sidecar))
      expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    },
  )

  test("#given a plugin that was never built #when installing #then it names the build command before settings change", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    await rm(join(pluginPath, "extensions", "omo.js"))
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = sandbox.install({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

    // then
    await expect(install).rejects.toThrow("run `bun run build:senpi-plugin`")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  // Security review 6075906719 L3: the manifest's import map resolves the SDK root's runtime files; without it bun would
  // resolve their specifiers through a manifest above the package.
  test("#given a packed plugin missing its own manifest #when installing #then artifact validation fails before settings change", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    await rm(join(pluginPath, "package.json"))
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = sandbox.install({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

    // then
    await expect(install).rejects.toThrow("missing required runtime artifacts")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
  })

  test("#given a packed plugin missing the dream persona #when installing #then artifact validation fails before settings change", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    await rm(join(pluginPath, "extensions", "dream-persona.md"))
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = sandbox.install({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

    // then
    await expect(install).rejects.toThrow("missing required runtime artifacts")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  test("#given a packed plugin missing the kibitzer persona #when installing #then artifact validation fails before settings change", async () => {
    // given: the kibitzer gate child boots from extensions/kibitzer-persona.md, so packing must
    // validate it exactly like the sibling personas the runtime needs.
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    await rm(join(pluginPath, "extensions", "kibitzer-persona.md"))
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = sandbox.install({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

    // then
    await expect(install).rejects.toThrow("missing required runtime artifacts")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  test("#given packed plugin missing runtime #when installing #then settings stay unchanged and no backup is written", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture({ runtime: false })
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = sandbox.install({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

    // then
    await expect(install).rejects.toThrow("missing required runtime artifacts")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  test.each(["omo-task.js", "omo-memory-sync-rpc.js"])(
    "#given packed plugin missing %s #when installing #then settings stay unchanged",
    async (artifact) => {
      const agentDir = await makeAgentDir()
      const pluginPath = await makePluginFixture()
      await rm(join(pluginPath, "extensions", artifact))

      const install = sandbox.install({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

      await expect(install).rejects.toThrow("missing required runtime artifacts")
      await expect(readFile(join(agentDir, "settings.json"), "utf8")).rejects.toThrow()
    },
  )

  // Regression: beta.40 shipped without plugin/skills-conditional, so the bundled x-search component
  // advertised a nonexistent skill path and senpi warned "skill path does not exist" at startup.
  test("#given a packed plugin missing the conditional x-search skill #when installing #then artifact validation fails before settings change", async () => {
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    await rm(join(pluginPath, "skills-conditional", "x-search", "SKILL.md"))

    const install = sandbox.install({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

    await expect(install).rejects.toThrow("missing required runtime artifacts")
    await expect(readFile(join(agentDir, "settings.json"), "utf8")).rejects.toThrow()
  })

  // The browser skill is the only shipped owner of real-browser automation; a payload that drops it
  // leaves the agent with no path to the user's logged-in browser and no error until a task needs one.
  test("#given a packed plugin missing the browser skill #when installing #then artifact validation fails before settings change", async () => {
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    await rm(join(pluginPath, "skills", "browser", "SKILL.md"))

    const install = sandbox.install({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath })

    await expect(install).rejects.toThrow("missing required runtime artifacts")
    await expect(readFile(join(agentDir, "settings.json"), "utf8")).rejects.toThrow()
  })
})

describe("runSenpiUninstaller", () => {
  test("#given mixed package settings #when uninstalling #then only the omo-senpi plugin path is removed", async () => {
    // given
    const agentDir = await makeAgentDir()
    const pluginPath = await makePluginFixture()
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        theme: "dark",
        packages: ["keep-me", pluginPath, "also-keep-me", pluginPath],
      }),
    )

    // when
    const result = await sandbox.uninstall({
      env: { HOME: await makeAgentDir(), SENPI_CODING_AGENT_DIR: agentDir },
      repoRoot,
      pluginPath,
    })

    // then
    const settings = await readSettings(agentDir)
    expect(result.removed).toBe(true)
    expect(settings).toEqual({ theme: "dark", packages: ["keep-me", "also-keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(1)
  })
})
