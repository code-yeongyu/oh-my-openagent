import { beforeAll, describe, expect, test } from "bun:test"
import { execFile } from "node:child_process"
import { chmod, mkdtemp, readdir, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import { buildCodexInstaller } from "../../../../script/build-codex-install.ts"
import { listBuiltDevArtifacts } from "../../../../script/regenerable-dev-artifacts.mjs"
import { buildDaemonLaunchSpec } from "./build-daemon-launch-spec.mjs"
import { BUILD_HOOK_OUTER_BOUND_MS, createBuildFixture } from "./build-extension.test-support.mjs"
import { buildInstallCli, checkInstallCliCurrent } from "./build-install.mjs"

const INSTALLER = "packages/omo-senpi/plugin/scripts/install.mjs"
const SUPERVISOR = "packages/omo-senpi/plugin/extensions/memory-run-supervisor.mjs"
const CODEX_INSTALLER = "packages/omo-codex/scripts/install-dist/install-local.mjs"
const installerScript = new URL("./build-install.mjs", import.meta.url)
const execFileAsync = promisify(execFile)

// The Senpi installer is run through an interpreter; the supervisor keeps its historical executable
// mode, and the Codex installer supports direct execution. Other generated files are data (0644).
const expectedModes = new Map([
  [INSTALLER, 0o644],
  [SUPERVISOR, 0o755],
  [CODEX_INSTALLER, 0o755],
])

const fixture = createBuildFixture()

describe("generated output modes", () => {
  beforeAll(() => fixture.warmBuilds({ reproduction: false }), BUILD_HOOK_OUTER_BOUND_MS)

  test("#given fresh builds outside the checkout #then each artifact keeps its intended mode", async () => {
    const staging = await mkdtemp(join(tmpdir(), "omo-generated-modes-"))
    try {
      await buildInstallCli({ outputPath: join(staging, INSTALLER) })
      await buildCodexInstaller({ outputPath: join(staging, CODEX_INSTALLER) })
      await buildDaemonLaunchSpec({
        outputPath: join(staging, "packages/omo-senpi/plugin/daemon-launch-spec.json"),
      })

      const plugin = "packages/omo-senpi/plugin"
      const { root } = await fixture.sharedOutputs()
      const outputs = new Map(listBuiltDevArtifacts(staging).map((path) => [path, join(staging, path)]))
      // The shared build fixture places extension outputs at its root and SDK outputs under runtime/.
      for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
        if (entry.isDirectory()) continue
        const file = join(entry.parentPath, entry.name)
        const rel = relative(root, file).split(sep).join("/")
        const path = rel.startsWith("runtime/") ? `${plugin}/${rel}` : `${plugin}/extensions/${rel}`
        outputs.set(path, file)
      }

      expect([...expectedModes.keys()].filter((path) => !outputs.has(path))).toEqual([])
      const violations = []
      for (const [path, file] of outputs) {
        const info = await stat(file)
        const expected = expectedModes.get(path) ?? 0o644
        const mode = info.mode & 0o7777
        if (!info.isFile()) violations.push(`${path}: not a regular file`)
        else if (process.platform !== "win32" && mode !== expected)
          violations.push(`${path}: mode ${mode.toString(8)}, expected ${expected.toString(8)}`)
      }
      expect(violations).toEqual([])
    } finally {
      await rm(staging, { recursive: true, force: true })
    }
  })
})

test("#given a redirected Native plugin build #then it keeps the executable installer mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-native-install-mode-"))
  try {
    const env = { ...process.env, OMO_SENPI_PLUGIN_OUTPUT: root }
    const script = fileURLToPath(installerScript)
    await execFileAsync("node", [script], { env })
    const info = await stat(join(root, "scripts", "install.mjs"))
    expect(info.isFile()).toBe(true)
    if (process.platform !== "win32") expect(info.mode & 0o7777).toBe(0o755)
    await execFileAsync("node", [script, "--check"], { env })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("#given a fresh Senpi installer #then the standalone check rejects a POSIX mode-only flip", async () => {
  const root = await mkdtemp(join(tmpdir(), "omo-install-mode-check-"))
  try {
    const outputPath = join(root, "install.mjs")
    await buildInstallCli({ outputPath })
    expect(await checkInstallCliCurrent({ outputPath })).toEqual({ current: true })
    if (process.platform !== "win32") {
      await chmod(outputPath, 0o755)
      expect(await checkInstallCliCurrent({ outputPath })).toEqual({
        current: false,
        reason: `wrong installer mode: ${outputPath} has 755, expected 644`,
      })
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
