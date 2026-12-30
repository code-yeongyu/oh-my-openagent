// Run explicitly with Node, the runtime used by the payload verifiers.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { codexPluginLockDrift } from "../check-codex-plugin-lock.ts"
import { npmSpawnOptions } from "../npm-invocation.mjs"
import { parseNpmPackPaths } from "../npm-pack-paths.mjs"

test("the platform spawn options resolve npm and return its version", () => {
  const version = execFileSync("npm", ["--version"], { encoding: "utf8", ...npmSpawnOptions() })

  assert.match(version.trim(), /^\d+\.\d+\.\d+/)
})

test("npm pack --dry-run --json reports the fixture package and its manifest", (t) => {
  // given
  const cwd = mkdtempSync(join(tmpdir(), "omo-npm-pack-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "omo-pack-probe", version: "1.0.0", private: true }))

  // when
  const stdout = execFileSync(
    "npm",
    ["pack", "--dry-run", "--json", "--ignore-scripts", "--offline", "--no-update-notifier"],
    {
      cwd,
      encoding: "utf8",
      ...npmSpawnOptions(),
    },
  )

  // then
  assert.ok(parseNpmPackPaths(stdout).includes("package.json"))
  assert.match(stdout, /omo-pack-probe/)
})

test("codexPluginLockDrift detects linked workspace devDependencies drift via real offline npm (#14664, #16558)", (t) => {
  // given
  const repo = mkdtempSync(join(tmpdir(), "omo-codex-lock-contract-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const linked = { name: "@oh-my-opencode/lsp-core", version: "0.1.0" }
  const plugin = {
    name: "omo-codex-plugin",
    version: "5.1.102",
    devDependencies: { [linked.name]: "file:../../lsp-core" },
  }
  const lspDir = join(repo, "packages/lsp-core")
  const pluginDir = join(repo, "packages/omo-codex/plugin")
  mkdirSync(lspDir, { recursive: true })
  mkdirSync(pluginDir, { recursive: true })
  writeFileSync(
    join(lspDir, "package.json"),
    `${JSON.stringify({ ...linked, private: true, devDependencies: { "typescript-language-server": "6.1.0" } }, null, 2)}\n`,
  )
  writeFileSync(join(pluginDir, "package.json"), `${JSON.stringify({ ...plugin, private: true }, null, 2)}\n`)

  const committed = {
    name: plugin.name,
    version: plugin.version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": plugin,
      "../../lsp-core": { ...linked, dev: true },
      [`node_modules/${linked.name}`]: { resolved: "../../lsp-core", link: true },
    },
  }
  const committedText = `${JSON.stringify(committed, null, 2)}\n`
  const lockPath = join(pluginDir, "package-lock.json")
  writeFileSync(lockPath, committedText)

  // when
  const drift = codexPluginLockDrift(repo, ([command = "npm", ...args], cwd) => {
    execFileSync(command, [...args, "--offline"], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_DISABLE_COMPILE_CACHE: "1",
        npm_config_cache: join(repo, ".npm-cache"),
        npm_config_update_notifier: "false",
      },
      ...npmSpawnOptions(),
    })
  })

  // then
  assert.deepEqual(drift, ["packages[../../lsp-core]"])
  assert.equal(readFileSync(lockPath, "utf8"), committedText)
})
