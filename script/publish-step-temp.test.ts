import { expect, onTestFinished, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"
import { runReleaseBash } from "./fixtures/publish-gate-reuse-origin"
import {
  hermeticBashEnv,
  hermeticGitEnv,
  runWorkflowBash,
  runWorkflowBashAsync,
  writeHermeticGitConfig,
} from "./fixtures/workflow-shell"

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH")
  }
}

async function waitForPidExit(pid: number, maxWaitMs: number): Promise<boolean> {
  const deadline = Date.now() + maxWaitMs
  while (isPidAlive(pid)) {
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return true
}

test("Git Bash stages a Node entrypoint inside the case directory and cleans it up", () => {
  const root = mkdtempSync(join(tmpdir(), "publish temp "))
  try {
    const workflow = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8")
    const allocations = [...workflow.matchAll(/^\s*(proof_dir="\$\(mktemp[^\n]+\)")\s*$/gm)].map((m) => m[1]?.trim())
    expect(allocations.length).toBeGreaterThan(0)
    expect(new Set(allocations).size).toBe(1)
    const script = join(root, "step.sh")
    writeFileSync(
      script,
      `
      ${allocations[0]}
      printf '%s\\n' 'import {realpathSync} from "node:fs"; import {dirname} from "node:path"; console.log(realpathSync(dirname(dirname(process.argv[1]))))' > "$proof_dir/proof.mjs"
      node "$proof_dir/proof.mjs"
      exit 23
    `,
    )
    const result = runReleaseBash(root, script, {
      cwd: root,
      env: { PATH: process.env.PATH ?? "", HOME: root },
      encoding: "utf8",
    })
    expect(result.status, result.stderr).toBe(23)
    expect(dirname(result.stdout.trim())).toBe(realpathSync(root))
    expect(readdirSync(root)).toEqual(["step.sh"])
  } finally {
    removeTreeSync(root, { maxRetries: 10, retryDelay: 200 })
  }
})

test("#given the hermetic workflow-shell env #when bash runs or times out #then /tmp is owned per case, git maintenance is disabled, and descendants are terminated before cleanup (#16310)", async () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-shell-contract-"))
  // Registered before any spawn: a test that times out never reaches a finally block (#16320).
  onTestFinished(() => removeTreeSync(root, { maxRetries: 10, retryDelay: 200 }))
  const caseTmp = join(root, "tmp")
  const gitConfig = join(root, "gitconfig")
  writeHermeticGitConfig(gitConfig)
  const env = hermeticGitEnv({ home: root, gitConfig, tempDir: caseTmp })
  expect(existsSync(caseTmp)).toBe(true)
  expect(env.TEMP).toBe(caseTmp)
  expect(env.TMPDIR).toBe(caseTmp)
  // TMP seeds MSYS2's session-wide /tmp mount, so it names a directory no case removes (#16448).
  expect(existsSync(env.TMP ?? "")).toBe(true)
  expect(relative(root, env.TMP ?? "").startsWith("..")).toBe(true)

  const gitGet = (key: string) => {
    const result = spawnSync("git", ["config", "--get", key], {
      cwd: root,
      encoding: "utf8",
      windowsHide: true,
      env,
    })
    expect(result.status, result.stderr).toBe(0)
    return result.stdout.trim()
  }
  expect(gitGet("maintenance.auto")).toBe("false")
  expect(gitGet("maintenance.autoDetach")).toBe("false")
  expect(gitGet("gc.autoDetach")).toBe("false")

  const probe = await runWorkflowBashAsync(
    root,
    root,
    'd="$(mktemp -d "$RUNNER_TEMP/probe.XXXXXX")"; printf "%s\\n" "$d"; rm -rf "$d"',
    env,
  )
  expect(probe.status, probe.output).toBe(0)
  expect(probe.output).not.toContain("could not find /tmp")

  const heldDir = join(root, "held-by-child")
  mkdirSync(heldDir, { recursive: true })
  const pidFile = join(heldDir, "child.pid")
  const timedOut = await runWorkflowBashAsync(
    root,
    heldDir,
    "sleep 30 > held.log &\necho $! > child.pid\nwait",
    env,
    process.platform === "win32" ? 1_500 : 500,
  )
  expect(timedOut.status).toBe(-1)
  expect(timedOut.output).toContain("timed out")
  if (process.platform !== "win32" && existsSync(pidFile)) {
    const childPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10)
    if (Number.isInteger(childPid) && childPid > 0) {
      expect(await waitForPidExit(childPid, 2_000)).toBe(true)
    }
  }
  removeTreeSync(heldDir, { maxRetries: 10, retryDelay: 200 })
  expect(existsSync(heldDir)).toBe(false)
  expect(readdirSync(root).filter((entry) => entry.startsWith("runner-temp-"))).toEqual([])
})

test("#given MSYS2 mounting /tmp from the TMP of the session's first bash #when every workflow-shell run's case dirs are removed #then each TMP handed to bash still exists for the bash that runs next (#16448)", async () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-shell-tmp-seed-"))
  onTestFinished(() => removeTreeSync(root, { maxRetries: 10, retryDelay: 200 }))
  const caseTmp = join(root, "tmp")
  const env = hermeticBashEnv(caseTmp, { HOME: root })
  // MSYS bash sees TMP in POSIX form; print it as the Windows path the mount was built from.
  const printTmp = 'if command -v cygpath >/dev/null; then cygpath -w "$TMP"; else printf "%s\\n" "$TMP"; fi'
  const script = join(root, "print-tmp.sh")
  writeFileSync(script, printTmp)

  const asyncRun = await runWorkflowBashAsync(root, root, printTmp, env)
  const syncRun = runWorkflowBash(root, script, { cwd: root, env, encoding: "utf8" })
  expect(asyncRun.status, asyncRun.output).toBe(0)
  expect(syncRun.status, syncRun.stderr).toBe(0)
  const seeds = [env.TMP ?? "", asyncRun.output.trim(), syncRun.stdout.trim()]

  // Each run has removed its runner temp; the case now removes its own temp dir, as its teardown would. Another
  // worker's bash started meanwhile keeps the session's mount table, with /tmp still at the TMP its first bash got.
  removeTreeSync(caseTmp, { maxRetries: 10, retryDelay: 200 })
  for (const seed of seeds) {
    expect(seed.length).toBeGreaterThan(0)
    expect(existsSync(seed), `TMP handed to bash was removed: ${seed}`).toBe(true)
  }
})

test("#given a step whose descendant escapes the tree kill and holds the pipes #when the step times out #then the run settles at its deadline instead of waiting for that descendant (#16320)", async () => {
  const root = mkdtempSync(join(tmpdir(), "workflow-shell-survivor-"))
  const pidFile = join(root, "survivor.pid")
  const readSurvivorPid = () => Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10)
  onTestFinished(() => {
    if (existsSync(pidFile) && isPidAlive(readSurvivorPid())) process.kill(readSurvivorPid(), "SIGKILL")
    removeTreeSync(root, { maxRetries: 10, retryDelay: 200 })
  })
  const env = hermeticBashEnv(join(root, "tmp"), { HOME: root })
  // A detached grandchild leaves the step's process group (POSIX) and the Windows tree (its launcher
  // exits), runs outside the fixture, and inherits stdout/stderr: the shape of the MSYS2 orphan that
  // `taskkill /T` missed. It lives 60s on its own, far past this test's budget.
  const launcher = [
    'const { spawn } = require("node:child_process")',
    'const { parse } = require("node:path")',
    'const survivor = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, windowsHide: true, cwd: parse(process.cwd()).root, stdio: ["ignore", "inherit", "inherit"] })',
    'require("node:fs").writeFileSync(process.argv[2], String(survivor.pid))',
    "survivor.unref()",
  ].join("; ")
  writeFileSync(join(root, "launch-survivor.cjs"), launcher)

  const timedOut = await runWorkflowBashAsync(
    root,
    root,
    "node launch-survivor.cjs survivor.pid\nsleep 30",
    env,
    process.platform === "win32" ? 1_500 : 500,
  )

  expect(timedOut.status, timedOut.output).toBe(-1)
  expect(timedOut.output).toContain("timed out")
  // Still alive and still holding the pipes: the run settled without waiting for its EOF.
  expect(isPidAlive(readSurvivorPid())).toBe(true)
})
