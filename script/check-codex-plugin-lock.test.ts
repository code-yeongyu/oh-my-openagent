import { expect, onTestFinished, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveNpm } from "../packages/omo-senpi/plugin/scripts/bounded-stage.test-support.mjs"
import { remainingTestTime } from "../test-support/test-deadline"
import { CODEX_PLUGIN_LOCK_REFRESH, codexPluginLockDrift } from "./check-codex-plugin-lock.ts"

const root = fileURLToPath(new URL("../", import.meta.url))

// As in #10911, own npm's Node process, not a cmd.exe that can leave npm holding the fixture open.
// Only a linked package is installed, offline and without scripts. Leave the last tenth of the test for teardown.
function runOfflineNpm(
  [command, ...args]: readonly string[],
  cwd: string,
  npm = resolveNpm(),
  timeout = Math.max(1, Math.floor(remainingTestTime())),
) {
  if (command !== "npm" || !npm) throw new Error("Cannot resolve the npm CLI for the offline lock refresh")
  const start = performance.now()
  const result = spawnSync(npm.node, ["--single-threaded", npm.cli, ...args, "--offline"], {
    cwd,
    // Do not pipe npm's stderr here. On Windows npm can finish its work while a descendant still owns the
    // inherited pipe handle, leaving spawnSync waiting until its timeout even though npm reported completion.
    // The lock refresh is intentionally silent; the bounded result below is the diagnostic we need.
    stdio: ["ignore", "ignore", "ignore"],
    env: { ...process.env, npm_config_cache: join(cwd, ".npm-cache") },
    timeout,
    killSignal: "SIGKILL",
    windowsHide: true,
  })
  const elapsed = Math.round(performance.now() - start)
  const detail = `offline npm refresh wall=${elapsed}ms status=${result.status} signal=${result.signal}`
  if (result.error || result.status !== 0) {
    const error: NodeJS.ErrnoException | undefined = result.error
    return {
      pid: result.pid,
      failure: `${detail} limit=${timeout}ms: ${error?.code ?? error?.message ?? "npm exited unsuccessfully"}`,
    }
  }
  if (process.env.CI) console.error(`[codex-plugin-lock] ${detail}`)
  return { pid: result.pid, failure: null }
}

function offlineNpm(argv: readonly string[], cwd: string) {
  const { failure } = runOfflineNpm(argv, cwd)
  if (failure) throw new Error(failure)
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function stopDetachedDescendant(pidFile: string): Promise<void> {
  if (!existsSync(pidFile)) return
  const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10)
  if (!Number.isInteger(pid) || pid <= 0 || !isProcessAlive(pid)) return

  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
  } else {
    try {
      process.kill(pid, "SIGKILL")
    } catch {
      // The descendant exited between the liveness check and the kill.
    }
  }

  const deadline = Date.now() + 5_000
  while (isProcessAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  if (isProcessAlive(pid)) throw new Error(`detached fixture descendant ${pid} did not exit`)
}

function manifest(dir: string, body: object) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(body, null, 2)}\n`)
}

// A repo whose plugin lock was written before the linked lsp-core gained dev dependencies (#14664's shape).
function fixture() {
  const repo = mkdtempSync(join(tmpdir(), "codex-plugin-lock-"))
  const detachedPidFile = join(repo, "detached-descendant.pid")
  onTestFinished(async () => {
    try {
      await stopDetachedDescendant(detachedPidFile)
    } finally {
      rmSync(repo, { recursive: true, force: true })
    }
  })
  const linked = { name: "@oh-my-opencode/lsp-core", version: "0.1.0" }
  const plugin = {
    name: "omo-codex-plugin",
    version: "5.1.102",
    devDependencies: { [linked.name]: "file:../../lsp-core" },
  }
  const pluginDir = join(repo, "packages/omo-codex/plugin")
  manifest(join(repo, "packages/lsp-core"), { ...linked, private: true })
  manifest(pluginDir, { ...plugin, private: true })

  // Use the lock npm wrote for those manifests as the committed input, not a second npm install per test (#16558).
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
  return { repo, run: offlineNpm, lock }
}

test("a lock in step with every linked manifest passes", () => {
  const { repo, run } = fixture()

  expect(codexPluginLockDrift(repo, run)).toBeNull()
})

test("a linked package's new dev dependencies are reported by entry, and the committed lock is left as it was", () => {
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
})

test("a stalled offline refresh reports its deadline and has exited before fixture cleanup", () => {
  // given a real child with a finite lifetime even if the runner loses its deadline
  const { repo } = fixture()
  const cli = join(repo, "stalled npm.cjs")
  writeFileSync(cli, "setTimeout(() => {}, 4000)\n")

  // when its own deadline fires
  const { pid, failure } = runOfflineNpm(CODEX_PLUGIN_LOCK_REFRESH, repo, { node: "node", cli }, 200)

  // then the timeout belongs to the refresh, not the test, and the process is gone
  expect(failure).toMatch(/offline npm refresh .*ETIMEDOUT/)
  expect(pid).toBeGreaterThan(0)
  expect(() => process.kill(pid, 0)).toThrow()
})

test("a descendant holding npm's stderr open does not delay the offline refresh", () => {
  const { repo } = fixture()
  const cli = join(repo, "npm-with-stderr-descendant.cjs")
  writeFileSync(
    cli,
    `const fs = require("node:fs")
const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 4000)"], {
  stdio: ["ignore", "ignore", "inherit"],
  detached: true,
})
fs.writeFileSync("detached-descendant.pid", String(child.pid))
child.unref()
`,
  )

  const { failure } = runOfflineNpm(CODEX_PLUGIN_LOCK_REFRESH, repo, { node: process.execPath, cli }, 1000)

  expect(failure).toBeNull()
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
