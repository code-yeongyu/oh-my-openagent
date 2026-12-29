#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { chmod, mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const scriptDir = dirname(fileURLToPath(import.meta.url))
const pluginRoot = dirname(scriptDir)
const packageRoot = dirname(pluginRoot)
const repoRoot = join(packageRoot, "..", "..")
const entryPath = join(packageRoot, "src", "install", "cli-local.ts")
const stagedPluginRoot = process.env.OMO_SENPI_PLUGIN_OUTPUT
const outputPath = join(stagedPluginRoot ?? pluginRoot, "scripts", "install.mjs")
// Preserve the direct plugin's interpreter-only mode and the separately staged Native payload's executable mode.
const installMode = stagedPluginRoot === undefined ? 0o644 : 0o755

export async function buildInstallCli(options = {}) {
  const output = options.outputPath ?? outputPath
  await mkdir(dirname(output), { recursive: true })
  const result = spawnSync(
    "bun",
    [
      "build",
      entryPath,
      "--target",
      "node",
      "--format",
      "esm",
      "--outfile",
      output,
      "--external",
      "@code-yeongyu/senpi",
      "--external",
      "typebox",
      "--external",
      "typebox/compile",
      "--external",
      "typebox/value",
    ],
    {
      cwd: repoRoot,
      shell: process.platform === "win32",
      stdio: "inherit",
    },
  )
  if (result.error !== undefined) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
  if (process.platform !== "win32") await chmod(output, installMode)
  return { output }
}

/**
 * True when the on-disk installer matches a fresh build of its source. The installer embeds the
 * required-artifact list, so a stale copy demands files the plugin no longer ships and refuses to
 * install; nothing else in CI reads this artifact, which is why it needs its own gate.
 */
export async function checkInstallCliCurrent(options = {}) {
  const installed = options.outputPath ?? outputPath
  const tempRoot = await mkdtemp(join(tmpdir(), "omo-senpi-install-check-"))
  try {
    const { output } = await buildInstallCli({ outputPath: join(tempRoot, "scripts", "install.mjs") })
    const [current, fresh] = await Promise.all([
      readFile(installed, "utf8").catch(() => undefined),
      readFile(output, "utf8"),
    ])
    if (current === undefined) return { current: false, reason: `missing installer: ${installed}` }
    if (current !== fresh)
      return {
        current: false,
        reason: `stale installer: ${installed} differs from a fresh build of src/install/cli-local.ts`,
      }
    if (process.platform !== "win32") {
      const mode = (await stat(installed)).mode & 0o7777
      if (mode !== installMode)
        return {
          current: false,
          reason: `wrong installer mode: ${installed} has ${mode.toString(8)}, expected ${installMode.toString(8)}`,
        }
    }
    return { current: true }
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes("--check")) {
    const result = await checkInstallCliCurrent()
    if (!result.current) {
      console.error(`omo-senpi installer is not current: ${result.reason}`)
      process.exit(1)
    }
    console.log(`omo-senpi installer is current: ${outputPath}`)
  } else {
    await buildInstallCli()
    console.log(`Built omo-senpi installer: ${outputPath}`)
  }
}
