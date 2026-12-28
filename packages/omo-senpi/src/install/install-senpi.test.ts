/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join, relative, resolve } from "node:path"
import { runSenpiInstaller, runSenpiUninstaller } from "./install-senpi"
import { type InstallSandbox, useInstallSandboxes, writeFixtureFile } from "./install-test-fixture"
import { installLocalLauncher, localLauncherPath } from "./local-launcher"

const repoRoot = resolve(import.meta.dir, "../../../..")
const newSandbox = useInstallSandboxes()

async function readSettings(agentDir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(agentDir, "settings.json"), "utf8")) as Record<string, unknown>
}

async function backupFiles(agentDir: string): Promise<readonly string[]> {
  return (await readdir(agentDir)).filter((entry) => entry.startsWith("settings.json.") && entry.endsWith(".backup"))
}

// Every case installs inside its own sandbox: home, XDG and agent dirs under one temp root (#13253).
async function setup(options?: { readonly runtime?: boolean }): Promise<{
  readonly sandbox: InstallSandbox
  readonly agentDir: string
  readonly pluginPath: string
}> {
  const sandbox = newSandbox()
  return { sandbox, agentDir: sandbox.agentDir, pluginPath: await sandbox.pluginFixture(options) }
}

describe("runSenpiInstaller", () => {
  test("#given a sandbox agent dir #when installing twice #then it writes one absolute plugin package entry and creates backups", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()

    // when
    const first = await runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))
    const second = await runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    const settings = await readSettings(agentDir)
    expect(first.agentDir).toBe(agentDir)
    expect(second.pluginPath).toBe(pluginPath)
    expect(settings.packages).toEqual([pluginPath])
    expect(await backupFiles(agentDir)).toHaveLength(2)
  })

  test("#given existing user settings #when installing #then unrelated values are preserved and package entries are deduped", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        theme: "dark",
        packages: ["keep-me", "keep-me", pluginPath],
        nested: { enabled: true },
      }),
    )

    // when
    await runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    const settings = await readSettings(agentDir)
    expect(settings.theme).toBe("dark")
    expect(settings.nested).toEqual({ enabled: true })
    expect(settings.packages).toEqual(["keep-me", pluginPath])
    expect(await backupFiles(agentDir)).toHaveLength(1)
  })

  test("#given legacy goal and webfetch packages #when installing #then builtin-shadowing entries are removed", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()
    const legacyGoal = join(repoRoot, "packages", "pi-goal")
    const legacyWebfetch = join(repoRoot, "packages", "pi-webfetch")
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: ["keep-me", relative(agentDir, legacyGoal), legacyWebfetch, pluginPath],
      }),
    )

    // when
    await runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    const settings = await readSettings(agentDir)
    expect(settings.packages).toEqual(["keep-me", pluginPath])
  })

  test("#given a Windows packed runtime with a POSIX manifest mode #when installing #then matching content passes integrity", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()
    const runtimeEntry = join(pluginPath, "runtime", "ast-grep-mcp", "cli.js")
    await chmod(runtimeEntry, 0o700)

    // when
    const result = await runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath, platform: "win32" }))

    // then
    expect(result.ok).toBe(true)
    expect(await readSettings(agentDir)).toEqual({ packages: [pluginPath] })
  })

  test("#given a POSIX packed runtime with a mismatched manifest mode #when installing #then integrity fails", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()
    const runtimeEntry = join(pluginPath, "runtime", "ast-grep-mcp", "cli.js")
    await chmod(runtimeEntry, 0o700)

    // when
    const install = runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath, platform: "linux" }))

    // then
    await expect(install).rejects.toThrow("mode mismatch: manifest=493 actual=")
  })

  test("#given packed ast-grep runtime differs from its manifest #when installing #then integrity failure leaves settings unchanged", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()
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
    const install = runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    await expect(install).rejects.toThrow("ast-grep MCP runtime integrity error")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  test("#given packed ast-grep runtime missing its manifest #when installing #then integrity failure leaves settings unchanged", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()
    await rm(join(pluginPath, "runtime", "ast-grep-mcp", "manifest.json"))
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    await expect(install).rejects.toThrow("ast-grep MCP runtime integrity error")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  test("#given a packed plugin missing the run supervisor #when installing #then artifact validation fails before settings change", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()
    await rm(join(pluginPath, "extensions", "memory-run-supervisor.mjs"))
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    await expect(install).rejects.toThrow("missing required runtime artifacts")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  // Security review 6075906719 L3: the manifest's import map resolves the SDK root's runtime files; without it bun would
  // resolve their specifiers through a manifest above the package.
  test("#given a packed plugin missing its own manifest #when installing #then artifact validation fails before settings change", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()
    await rm(join(pluginPath, "package.json"))
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    await expect(install).rejects.toThrow("missing required runtime artifacts")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
  })

  test("#given a packed plugin missing the dream persona #when installing #then artifact validation fails before settings change", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()
    await rm(join(pluginPath, "extensions", "dream-persona.md"))
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    await expect(install).rejects.toThrow("missing required runtime artifacts")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  test("#given a packed plugin missing the kibitzer persona #when installing #then artifact validation fails before settings change", async () => {
    // given: the kibitzer gate child boots from extensions/kibitzer-persona.md, so packing must
    // validate it exactly like the sibling personas the runtime needs.
    const { sandbox, agentDir, pluginPath } = await setup()
    await rm(join(pluginPath, "extensions", "kibitzer-persona.md"))
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    await expect(install).rejects.toThrow("missing required runtime artifacts")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  test("#given packed plugin missing runtime #when installing #then settings stay unchanged and no backup is written", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup({ runtime: false })
    await mkdir(agentDir, { recursive: true })
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: ["keep-me"] }), "utf8")

    // when
    const install = runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    await expect(install).rejects.toThrow("missing required runtime artifacts")
    expect(await readSettings(agentDir)).toEqual({ packages: ["keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(0)
  })

  test.each(["omo-task.js", "omo-memory-sync-rpc.js"])(
    "#given packed plugin missing %s #when installing #then settings stay unchanged",
    async (artifact) => {
      const { sandbox, agentDir, pluginPath } = await setup()
      await rm(join(pluginPath, "extensions", artifact))

      const install = runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

      await expect(install).rejects.toThrow("missing required runtime artifacts")
      await expect(readFile(join(agentDir, "settings.json"), "utf8")).rejects.toThrow()
    },
  )

  // Regression: beta.40 shipped without plugin/skills-conditional, so the bundled x-search component
  // advertised a nonexistent skill path and senpi warned "skill path does not exist" at startup.
  test("#given a packed plugin missing the conditional x-search skill #when installing #then artifact validation fails before settings change", async () => {
    const { sandbox, agentDir, pluginPath } = await setup()
    await rm(join(pluginPath, "skills-conditional", "x-search", "SKILL.md"))

    const install = runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    await expect(install).rejects.toThrow("missing required runtime artifacts")
    await expect(readFile(join(agentDir, "settings.json"), "utf8")).rejects.toThrow()
  })

  // The browser skill is the only shipped owner of real-browser automation; a payload that drops it
  // leaves the agent with no path to the user's logged-in browser and no error until a task needs one.
  test("#given a packed plugin missing the browser skill #when installing #then artifact validation fails before settings change", async () => {
    const { sandbox, agentDir, pluginPath } = await setup()
    await rm(join(pluginPath, "skills", "browser", "SKILL.md"))

    const install = runSenpiInstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    await expect(install).rejects.toThrow("missing required runtime artifacts")
    await expect(readFile(join(agentDir, "settings.json"), "utf8")).rejects.toThrow()
  })
})

describe("runSenpiUninstaller", () => {
  test("#given mixed package settings #when uninstalling #then only the omo-senpi plugin path is removed", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()
    await writeFile(
      join(agentDir, "settings.json"),
      JSON.stringify({
        theme: "dark",
        packages: ["keep-me", pluginPath, "also-keep-me", pluginPath],
      }),
    )

    // when
    const result = await runSenpiUninstaller(sandbox.installOptions({ repoRoot, pluginPath }))

    // then
    const settings = await readSettings(agentDir)
    expect(result.removed).toBe(true)
    expect(settings).toEqual({ theme: "dark", packages: ["keep-me", "also-keep-me"] })
    expect(await backupFiles(agentDir)).toHaveLength(1)
  })
})

// #13253: failure-path cases once called the installer with an environment that had no HOME, so the installer fell back
// to the home of the process, and a regression in the check under test replaced the real launcher. The process home here
// stands for the real one; it lives inside the sandbox, so a regression writes where the assertion sees it.
describe("#given an injected environment without HOME", () => {
  async function withProcessHome<T>(home: string, run: () => Promise<T>): Promise<T> {
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
    process.env.HOME = home
    process.env.USERPROFILE = home
    try {
      return await run()
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
    }
  }

  test("#when installing a valid plugin #then it refuses before the first write and the process home stays untouched", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()
    const processHome = join(sandbox.root, "process-home")

    // when
    const install = withProcessHome(processHome, () =>
      runSenpiInstaller({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath }),
    )

    // then
    await expect(install).rejects.toThrow("environment without HOME")
    expect(existsSync(processHome)).toBe(false)
    expect(existsSync(join(agentDir, "settings.json"))).toBe(false)
  })

  test("#when uninstalling #then it refuses and the process home's launcher survives", async () => {
    // given
    const { sandbox, agentDir, pluginPath } = await setup()
    const processHome = join(sandbox.root, "process-home")
    installLocalLauncher({ pluginPath, senpiCliPath: join(repoRoot, "cli.js"), homeDir: processHome })

    // when
    const uninstall = withProcessHome(processHome, () =>
      runSenpiUninstaller({ env: { SENPI_CODING_AGENT_DIR: agentDir }, repoRoot, pluginPath }),
    )

    // then
    await expect(uninstall).rejects.toThrow("environment without HOME")
    expect(existsSync(localLauncherPath(processHome))).toBe(true)
    expect(existsSync(join(agentDir, "settings.json"))).toBe(false)
  })
})
