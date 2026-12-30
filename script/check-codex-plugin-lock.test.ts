import { expect, onTestFinished, test } from "bun:test"
import type { SpawnSyncOptionsWithStringEncoding } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, posix } from "node:path"
import { fileURLToPath } from "node:url"
import { CODEX_PLUGIN_LOCK_REFRESH, codexPluginLockDrift, runNpm } from "./check-codex-plugin-lock.ts"
import { npmSpawnOptions } from "./npm-invocation.mjs"

const root = fileURLToPath(new URL("../", import.meta.url))
const PLUGIN_DIR = "packages/omo-codex/plugin"

type PackageManifest = {
  readonly name: string
  readonly version: string
  readonly private?: boolean
  readonly dependencies?: Readonly<Record<string, string>>
  readonly devDependencies?: Readonly<Record<string, string>>
}

type LockPackageEntry = {
  readonly name?: string
  readonly version?: string
  readonly dev?: boolean
  readonly dependencies?: Readonly<Record<string, string>>
  readonly devDependencies?: Readonly<Record<string, string>>
  readonly resolved?: string
  readonly link?: boolean
}

function manifest(dir: string, body: PackageManifest) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(body, null, 2)}\n`)
}

function readManifest(dir: string): PackageManifest {
  return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageManifest
}

// Run the real npm `--package-lock-only --offline` contract via `node --test script/qa/npm-invocation.integration.mjs`.
// Even an offline linked-package refresh can outlast a loaded Windows shard's per-test budget (#16478, #16558).
function fakeLinkedLockRefresh(
  onInvoke?: (argv: readonly string[], cwd: string) => void,
): (argv: readonly string[], cwd: string) => void {
  return (argv, cwd) => {
    onInvoke?.(argv, cwd)
    const pluginDir = join(cwd, PLUGIN_DIR)
    const plugin = readManifest(pluginDir)
    const packages: Record<string, LockPackageEntry> = {
      "": {
        name: plugin.name,
        version: plugin.version,
        ...(plugin.dependencies ? { dependencies: plugin.dependencies } : {}),
        ...(plugin.devDependencies ? { devDependencies: plugin.devDependencies } : {}),
      },
    }

    const linkGroups: ReadonlyArray<readonly [Readonly<Record<string, string>> | undefined, boolean]> = [
      [plugin.dependencies, false],
      [plugin.devDependencies, true],
    ]
    for (const [deps, isDev] of linkGroups) {
      for (const [depName, spec] of Object.entries(deps ?? {})) {
        if (!spec.startsWith("file:")) continue
        const relPath = posix.normalize(spec.slice("file:".length))
        const target = readManifest(join(pluginDir, relPath))
        packages[relPath] = {
          name: target.name,
          version: target.version,
          ...(isDev ? { dev: true } : {}),
          ...(target.dependencies ? { dependencies: target.dependencies } : {}),
          ...(target.devDependencies ? { devDependencies: target.devDependencies } : {}),
        }
        packages[`node_modules/${depName}`] = { resolved: relPath, link: true }
      }
    }

    const refreshed = {
      name: plugin.name,
      version: plugin.version,
      lockfileVersion: 3,
      requires: true,
      packages,
    }
    writeFileSync(join(pluginDir, "package-lock.json"), `${JSON.stringify(refreshed, null, 2)}\n`)
  }
}

// A repo whose plugin lock was written before the linked lsp-core gained dev dependencies (#14664's shape).
function fixture() {
  const repo = mkdtempSync(join(tmpdir(), "codex-plugin-lock-"))
  onTestFinished(() => rmSync(repo, { recursive: true, force: true }))

  const linked = { name: "@oh-my-opencode/lsp-core", version: "0.1.0" }
  const plugin = {
    name: "omo-codex-plugin",
    version: "5.1.102",
    devDependencies: { [linked.name]: "file:../../lsp-core" },
  }
  const pluginDir = join(repo, PLUGIN_DIR)
  manifest(join(repo, "packages/lsp-core"), { ...linked, private: true })
  manifest(pluginDir, { ...plugin, private: true })

  const lock = join(pluginDir, "package-lock.json")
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
  writeFileSync(lock, `${JSON.stringify(committed, null, 2)}\n`)
  return { repo, lock }
}

test("a lock in step with every linked manifest passes", () => {
  // given
  const { repo, lock } = fixture()
  const committed = readFileSync(lock, "utf8")
  const invocations: Array<{ readonly argv: readonly string[]; readonly cwd: string }> = []

  // when
  const drift = codexPluginLockDrift(
    repo,
    fakeLinkedLockRefresh((argv, cwd) => {
      invocations.push({ argv, cwd })
    }),
  )

  // then
  expect(drift).toBeNull()
  expect(invocations).toEqual([{ argv: CODEX_PLUGIN_LOCK_REFRESH, cwd: repo }])
  expect(readFileSync(lock, "utf8")).toBe(committed)
})

test("a linked package's new dev dependencies are reported by entry, and the committed lock is left as it was", () => {
  // given
  const { repo, lock } = fixture()
  manifest(join(repo, "packages/lsp-core"), {
    name: "@oh-my-opencode/lsp-core",
    version: "0.1.0",
    private: true,
    devDependencies: { "typescript-language-server": "6.1.0" },
  })
  const committed = readFileSync(lock, "utf8")

  // when
  const drift = codexPluginLockDrift(repo, fakeLinkedLockRefresh())

  // then
  expect(drift).toEqual(["packages[../../lsp-core]"])
  expect(readFileSync(lock, "utf8")).toBe(committed)
})

test("top-level, added, and removed lock entries are reported and the committed lock is restored", () => {
  // given
  const { repo, lock } = fixture()
  const committed = readFileSync(lock, "utf8")
  manifest(join(repo, "packages/rules-engine"), {
    name: "@oh-my-opencode/rules-engine",
    version: "0.2.0",
    private: true,
  })
  manifest(join(repo, PLUGIN_DIR), {
    name: "omo-codex-plugin",
    version: "5.1.103",
    private: true,
    devDependencies: { "@oh-my-opencode/rules-engine": "file:../../rules-engine" },
  })

  // when
  const drift = codexPluginLockDrift(repo, fakeLinkedLockRefresh())

  // then
  expect(drift).toEqual([
    "version",
    "packages[]",
    "packages[../../lsp-core]",
    "packages[node_modules/@oh-my-opencode/lsp-core]",
    "packages[../../rules-engine]",
    "packages[node_modules/@oh-my-opencode/rules-engine]",
  ])
  expect(readFileSync(lock, "utf8")).toBe(committed)
})

test("a refresh failure still restores the committed lock bytes", () => {
  // given
  const { repo, lock } = fixture()
  const committed = readFileSync(lock, "utf8")
  const failingRun = () => {
    writeFileSync(lock, '{"corrupted":true}\n')
    throw new Error("simulated npm failure")
  }

  // when / then
  expect(() => codexPluginLockDrift(repo, failingRun)).toThrow("simulated npm failure")
  expect(readFileSync(lock, "utf8")).toBe(committed)
})

test("runNpm forwards npmSpawnOptions and disables Node compile cache", () => {
  // given
  const calls: Array<{
    readonly command: string
    readonly args: readonly string[]
    readonly options: SpawnSyncOptionsWithStringEncoding
  }> = []

  // when
  runNpm(CODEX_PLUGIN_LOCK_REFRESH, root, (command, args, options) => {
    calls.push({ command, args, options })
    return { status: 0, stderr: "", error: undefined }
  })

  // then
  expect(calls).toHaveLength(1)
  const [call] = calls
  expect(call?.command).toBe(CODEX_PLUGIN_LOCK_REFRESH[0])
  expect(call?.args).toEqual(CODEX_PLUGIN_LOCK_REFRESH.slice(1))
  expect(call?.options.cwd).toBe(root)
  expect(call?.options.env?.NODE_DISABLE_COMPILE_CACHE).toBe("1")
  expect(call?.options.shell).toBe(npmSpawnOptions().shell)
})

test("runNpm surfaces spawn errors when status is null", () => {
  // when / then
  expect(() =>
    runNpm(CODEX_PLUGIN_LOCK_REFRESH, root, () => ({
      status: null,
      stderr: "",
      error: new Error("spawnSync npm ENOENT"),
    })),
  ).toThrow(/failed to start: spawnSync npm ENOENT/)
})

test("runNpm reports stderr when npm exits non-zero", () => {
  // when / then
  expect(() =>
    runNpm(CODEX_PLUGIN_LOCK_REFRESH, root, () => ({
      status: 1,
      stderr: "npm error lockfile drift",
      error: undefined,
    })),
  ).toThrow(/npm error lockfile drift/)
})

test("the check refreshes the lock with exactly the release stamp's npm command", () => {
  const stamp = readFileSync(join(root, ".github/scripts/release-state-stamp.sh"), "utf8")
  const lines = stamp.split("\n").filter((line) => line.includes("install --package-lock-only"))

  expect(lines.map((line) => line.trim().split(/\s+/))).toEqual([[...CODEX_PLUGIN_LOCK_REFRESH]])
})

test("every pull request's typecheck job runs the check", () => {
  const workflow = Bun.YAML.parse(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")) as {
    jobs: Record<string, { steps: Array<{ if?: string; run?: string }> }>
  }
  const step = workflow.jobs.typecheck.steps.find(
    (candidate) => candidate.run === "bun script/check-codex-plugin-lock.ts",
  )

  expect(step).toBeDefined()
  expect(step?.if).toBeUndefined()
})
