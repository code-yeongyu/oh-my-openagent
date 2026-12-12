import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { CODEX_PLUGIN_LOCK_REFRESH, codexPluginLockDrift } from "./check-codex-plugin-lock.ts"

const root = fileURLToPath(new URL("../", import.meta.url))
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// Each npm-driven test runs real npm processes against an empty cache. A cold first npm start on a hosted Windows runner
// took over 30 s (bun's default test timeout) where Linux takes under 1 s, so these tests carry their own budget, and
// each npm call is bounded below it so a hung npm fails with its own message instead of the test timeout.
const NPM_TEST_TIMEOUT_MS = 120_000
const NPM_CALL_TIMEOUT_MS = 50_000

// The real refresh, offline: the fixture's only dependency is a linked workspace package, so no registry read is needed.
function offlineNpm(cache: string) {
  return (argv: readonly string[], cwd: string) => {
    const result = spawnSync(argv[0], [...argv.slice(1), "--offline"], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, npm_config_cache: cache },
      shell: process.platform === "win32",
      timeout: NPM_CALL_TIMEOUT_MS,
    })
    if (result.error) throw new Error(`${argv.join(" ")} did not finish: ${result.error.message}`)
    if (result.status !== 0) throw new Error(`${argv.join(" ")} failed: ${result.stderr}`)
  }
}

function manifest(dir: string, body: object) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(body, null, 2)}\n`)
}

// A repo whose plugin lock was written before the linked lsp-core gained dev dependencies (#14664's shape).
function fixture() {
  const repo = mkdtempSync(join(tmpdir(), "codex-plugin-lock-"))
  dirs.push(repo)
  const run = offlineNpm(join(repo, ".npm-cache"))
  manifest(join(repo, "packages/lsp-core"), { name: "@oh-my-opencode/lsp-core", version: "0.1.0", private: true })
  manifest(join(repo, "packages/omo-codex/plugin"), {
    name: "omo-codex-plugin",
    version: "5.1.102",
    private: true,
    devDependencies: { "@oh-my-opencode/lsp-core": "file:../../lsp-core" },
  })
  run(CODEX_PLUGIN_LOCK_REFRESH, repo)
  return { repo, run, lock: join(repo, "packages/omo-codex/plugin/package-lock.json") }
}

test(
  "a lock in step with every linked manifest passes",
  () => {
    const { repo, run } = fixture()

    expect(codexPluginLockDrift(repo, run)).toBeNull()
  },
  NPM_TEST_TIMEOUT_MS,
)

test(
  "a linked package's new dev dependencies are reported by entry, and the committed lock is left as it was",
  () => {
    const { repo, run, lock } = fixture()
    manifest(join(repo, "packages/lsp-core"), {
      name: "@oh-my-opencode/lsp-core",
      version: "0.1.0",
      private: true,
      devDependencies: { "typescript-language-server": "6.1.0" },
    })
    const committed = readFileSync(lock, "utf8")

    expect(codexPluginLockDrift(repo, run)).toEqual(["packages[../../lsp-core]"])
    expect(readFileSync(lock, "utf8")).toBe(committed)
  },
  NPM_TEST_TIMEOUT_MS,
)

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
