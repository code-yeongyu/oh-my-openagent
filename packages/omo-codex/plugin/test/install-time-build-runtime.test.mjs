import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const root = dirname(dirname(fileURLToPath(import.meta.url)))

test("#given aggregate build scripts #when inspected #then component CLIs are bundled with Bun", async () => {
  // given
  const buildComponentsScript = await readFile(join(root, "scripts", "build-components.mjs"), "utf8")

  // when
  const componentBuildScript = buildComponentsScript

  // then
  assert.match(
    componentBuildScript,
    /"bun", \["build", entry, "--target", "node", "--format", "esm", "--outfile", output\]/,
  )
  assert.doesNotMatch(componentBuildScript, /\bbun\s+run\b/)
})

test("#given a plugin path with spaces #when building a workspace #then its bundled CLI runs in Node", async (t) => {
  const plugin = await mkdtemp(join(tmpdir(), "omo plugin build-"))
  t.after(() => rm(plugin, { recursive: true, force: true }))
  const component = join(plugin, "components", "example")
  await mkdir(join(plugin, "scripts"))
  await copyFile(join(root, "scripts", "build-components.mjs"), join(plugin, "scripts", "build-components.mjs"))
  await mkdir(join(component, "src"), { recursive: true })
  await writeFile(join(plugin, "package.json"), JSON.stringify({ workspaces: ["components/example"] }))
  await writeFile(
    join(component, "package.json"),
    JSON.stringify({ name: "example", scripts: { build: "node -p 42 > value.json" } }),
  )
  await writeFile(join(component, "src", "cli.ts"), 'import value from "../value.json"\nconsole.log(value)\n')

  const options = { cwd: plugin, encoding: "utf8", windowsHide: true, timeout: 30_000 }
  const build = spawnSync(process.execPath, ["scripts/build-components.mjs"], options)
  assert.equal(build.status, 0, build.error?.message ?? build.stdout + build.stderr)

  const cli = spawnSync(process.execPath, [join(component, "dist", "cli.js")], options)
  assert.equal(cli.status, 0, cli.error?.message ?? cli.stderr)
  assert.equal(cli.stdout.trim(), "42")
})

test("#given aggregate build scripts #when inspected #then npm subprocesses resolve on Windows", async () => {
  // given
  const buildComponentsScript = await readFile(join(root, "scripts", "build-components.mjs"), "utf8")
  const buildBundledMcpRuntimesScript = await readFile(join(root, "scripts", "build-bundled-mcp-runtimes.mjs"), "utf8")

  // when
  const installTimeBuildScripts = [buildComponentsScript, buildBundledMcpRuntimesScript].join("\n")

  // then
  assert.match(installTimeBuildScripts, /process\.platform === "win32"/)
  assert.match(installTimeBuildScripts, /shell: process\.platform === "win32"/)
  assert.doesNotMatch(installTimeBuildScripts, /npm\.cmd/)
})

test("#given bundled MCP runtime builds #when a locked runtime has no node_modules #then npm ci bootstraps it before build", async () => {
  // given
  const buildBundledMcpRuntimesScript = await readFile(join(root, "scripts", "build-bundled-mcp-runtimes.mjs"), "utf8")

  // then
  assert.match(buildBundledMcpRuntimesScript, /package-lock\.json/)
  assert.match(buildBundledMcpRuntimesScript, /spawnSync\("npm", \["ci"\]/)
  assert.match(buildBundledMcpRuntimesScript, /!existsSync\(join\(runtime\.packageRoot, "node_modules"\)\)/)
})
