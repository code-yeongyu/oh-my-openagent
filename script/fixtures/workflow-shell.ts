import { type ChildProcess, spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { removeTreeSync } from "../../test-support/remove-tree"

/**
 * Use with `test.skipIf(POSIX_WORKFLOW_ONLY)` / `describe.skipIf(POSIX_WORKFLOW_ONLY)` for tests that
 * execute bash steps from Linux/macOS-only GitHub Actions jobs (`runs-on: ubuntu-*` or `macos-*`).
 *
 * Those workflow steps never execute on Windows in production. Running them under Windows MSYS2
 * `bash.exe` fork emulation adds no real coverage while producing MSYS2-only `/tmp` warnings,
 * slow process-spawn timeouts, and `EBUSY` handle leaks (#14805, #15444, #16310). Pure YAML and
 * static contract tests in the same files stay on plain `test`/`describe` and continue to run on
 * Windows, and Bun still discovers every file for `ci-shard-coverage.ts`.
 */
export const POSIX_WORKFLOW_ONLY = process.platform === "win32"

// Mirrors test-hermetic-home.ts (#11742): any fixture that replaces GIT_CONFIG_GLOBAL must keep
// background git maintenance disabled, or git >= 2.47 spawns a detached `git maintenance run --auto`
// that outlives the test and locks or dirties scratch dirs during teardown (#15495, #16310).
const HERMETIC_GIT_CONFIG = "[maintenance]\n\tauto = false\n\tautoDetach = false\n[gc]\n\tautoDetach = false\n"

const WINDOWS_SYSTEM_KEYS = ["SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "PATHEXT", "COMSPEC"] as const

function windowsBaseEnv(): Record<string, string> {
  if (process.platform !== "win32") return {}
  const env: Record<string, string> = {}
  for (const key of WINDOWS_SYSTEM_KEYS) {
    const value = process.env[key]
    if (value !== undefined) env[key] = value
  }
  return env
}

export function writeHermeticGitConfig(path: string, extra = ""): void {
  const suffix = extra.length > 0 && !extra.endsWith("\n") ? `${extra}\n` : extra
  writeFileSync(path, `${HERMETIC_GIT_CONFIG}${suffix}`)
}

export function hermeticBashEnv(tempDir: string, extra: Record<string, string> = {}): Record<string, string> {
  mkdirSync(tempDir, { recursive: true })
  return {
    ...windowsBaseEnv(),
    PATH: process.env.PATH ?? "",
    TMPDIR: tempDir,
    TEMP: tempDir,
    TMP: tempDir,
    ...extra,
  }
}

export interface HermeticGitEnvOptions {
  readonly home: string
  readonly gitConfig: string
  readonly tempDir: string
  readonly extra?: Record<string, string>
}

export function hermeticGitEnv(options: HermeticGitEnvOptions): Record<string, string> {
  return hermeticBashEnv(options.tempDir, {
    HOME: options.home,
    GIT_CONFIG_GLOBAL: options.gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    ...options.extra,
  })
}

// Git Bash's mktemp and native children must agree on an existing directory owned by this case,
// even when the hermetic subprocess env does not inherit the host's Windows TEMP (#14805, #16310).
export function runWorkflowBash(root: string, script: string, options: SpawnSyncOptionsWithStringEncoding) {
  const temp = mkdtempSync(join(root, "runner-temp-"))
  try {
    const command =
      process.platform === "win32"
        ? 'RUNNER_TEMP="$(cygpath -u "$RUNNER_TEMP")"; source "$(cygpath -u "$1")"'
        : 'source "$1"'
    return spawnSync("bash", ["-eo", "pipefail", "-c", command, "bash", script], {
      ...options,
      windowsHide: true,
      env: { ...windowsBaseEnv(), ...options.env, RUNNER_TEMP: temp, TMPDIR: temp, TEMP: temp, TMP: temp },
    })
  } finally {
    removeTreeSync(temp, { maxRetries: 10, retryDelay: 200 })
  }
}

async function killProcessTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return
  const killDirect = () => {
    try {
      child.kill("SIGKILL")
    } catch {
      // Already exited.
    }
  }
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL")
      return
    } catch {
      killDirect()
      return
    }
  }
  await new Promise<void>((resolve) => {
    let settled = false
    const finish = (needsFallback: boolean) => {
      if (settled) return
      settled = true
      if (needsFallback) killDirect()
      resolve()
    }
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      })
      killer.once("error", () => finish(true))
      killer.once("close", (code) => finish(code !== 0))
    } catch {
      finish(true)
    }
  })
}

export async function runWorkflowBashAsync(
  root: string,
  cwd: string,
  script: string,
  env: Record<string, string>,
  timeoutMs: number = process.platform === "win32" ? 25_000 : 15_000,
): Promise<{ status: number; output: string }> {
  const runnerTemp = mkdtempSync(join(root, "runner-temp-"))
  const scriptFile = join(runnerTemp, "step.sh")
  writeFileSync(scriptFile, script)
  const command =
    process.platform === "win32"
      ? 'RUNNER_TEMP="$(cygpath -u "$RUNNER_TEMP")"; source "$(cygpath -u "$1")"'
      : 'source "$1"'
  try {
    return await new Promise<{ status: number; output: string }>((resolve, reject) => {
      const child = spawn("bash", ["-eo", "pipefail", "-c", command, "bash", scriptFile], {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        env: {
          ...windowsBaseEnv(),
          ...env,
          RUNNER_TEMP: runnerTemp,
          TMPDIR: runnerTemp,
          TEMP: runnerTemp,
          TMP: runnerTemp,
        },
      })
      const chunks: string[] = []
      let timedOut = false
      let killPromise: Promise<void> | undefined
      let settled = false
      const finish = (result: { status: number; output: string }) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      child.stdout?.setEncoding("utf8")
      child.stderr?.setEncoding("utf8")
      child.stdout?.on("data", (chunk: string) => chunks.push(chunk))
      child.stderr?.on("data", (chunk: string) => chunks.push(chunk))
      const timer = setTimeout(() => {
        timedOut = true
        killPromise = killProcessTree(child)
      }, timeoutMs)
      child.once("error", (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
      child.once("close", (code, signal) => {
        void (killPromise ?? Promise.resolve()).finally(() => {
          let output = chunks.join("")
          if (timedOut) output += `\n[runWorkflowBashAsync timed out after ${timeoutMs}ms; signal=${signal ?? "none"}]`
          else if (code === null && signal !== null)
            output += `\n[runWorkflowBashAsync terminated by signal=${signal}]`
          finish({ status: timedOut ? -1 : (code ?? -1), output })
        })
      })
    })
  } finally {
    removeTreeSync(runnerTemp, { maxRetries: 10, retryDelay: 200 })
  }
}
