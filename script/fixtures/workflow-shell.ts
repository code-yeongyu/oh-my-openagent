import { type ChildProcess, spawn, spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { killProcessTree, runToCompletion } from "../../test-support/process-tree"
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

// MSYS2/Git Bash mounts /tmp (fstab `usertemp`) at the Windows temp path, GetTempPathW(), which reads TMP first. The
// mount table is built once, by the first MSYS process of the user session, in memory shared by every MSYS process;
// later ones reuse it while any of them lives and never read their own TMP. Parallel test workers keep it alive
// across cases, so a case-owned TMP that its case then removes leaves every later bash with no /tmp (#16448). TMP
// therefore names the OS temp dir, which outlives every case and run; TEMP (what Node's and Bun's os.tmpdir() read
// first on Windows) and TMPDIR (MSYS mktemp, bash here-documents) stay owned by the case.
function caseTempEnv(tempDir: string): Record<"TMPDIR" | "TEMP" | "TMP", string> {
  return { TMPDIR: tempDir, TEMP: tempDir, TMP: process.env.OMO_TEST_OS_TMPDIR ?? tmpdir() }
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
    ...caseTempEnv(tempDir),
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
      env: { ...windowsBaseEnv(), ...options.env, RUNNER_TEMP: temp, ...caseTempEnv(temp) },
    })
  } finally {
    removeTreeSync(temp, { maxRetries: 10, retryDelay: 200 })
  }
}

// Cygwin/MSYS2 runs an exec'd MSYS program (`sleep`, `cat`, ...) in a new Windows process whose
// spawning stub exits, so the Windows parent chain breaks and `taskkill /T` never reaches it (#16320).
// The MSYS parent links survive in /proc/<pid>/ppid: collect the whole tree under the step shell
// first (killing the shell would reparent its children to pid 1), then kill it in one shot.
const MSYS_TREE_KILL = `tree=" $1 "; grew=1
while [ "$grew" = 1 ]; do
  grew=0
  for entry in /proc/[0-9]*; do
    pid=\${entry#/proc/}
    case "$tree" in *" $pid "*) continue ;; esac
    read -r parent < "$entry/ppid" 2>/dev/null || continue
    case "$tree" in *" $parent "*) tree="$tree$pid "; grew=1 ;; esac
  done
done
kill -9 $tree 2>/dev/null || true`

async function killWorkflowShellTree(child: ChildProcess, msysShellPidFile: string): Promise<void> {
  if (process.platform === "win32" && existsSync(msysShellPidFile)) {
    const msysPid = readFileSync(msysShellPidFile, "utf8").trim()
    if (/^\d+$/.test(msysPid)) await runToCompletion("bash", ["-c", MSYS_TREE_KILL, "bash", msysPid])
  }
  // Native Windows children keep their spawning stub alive, so taskkill still walks to them.
  await killProcessTree(child)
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
  const msysShellPidFile = join(runnerTemp, "msys-shell.pid")
  const command =
    process.platform === "win32"
      ? 'RUNNER_TEMP="$(cygpath -u "$RUNNER_TEMP")"; printf "%s\\n" "$$" > "$RUNNER_TEMP/msys-shell.pid"; source "$(cygpath -u "$1")"'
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
          ...caseTempEnv(runnerTemp),
        },
      })
      const chunks: string[] = []
      let timedOut = false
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
      // Settle at the deadline once the tree kill is done, never at "close": a descendant the kill
      // could not reach still holds the inherited stdout/stderr, and "close" waits for their EOF
      // for as long as it lives (the win32 hang that outran the 30s test budget, #16320).
      const timer = setTimeout(() => {
        timedOut = true
        void killWorkflowShellTree(child, msysShellPidFile).then(() => {
          child.stdout?.destroy()
          child.stderr?.destroy()
          const signal = child.signalCode ?? "none"
          finish({
            status: -1,
            output: `${chunks.join("")}\n[runWorkflowBashAsync timed out after ${timeoutMs}ms; signal=${signal}]`,
          })
        })
      }, timeoutMs)
      child.once("error", (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
      child.once("close", (code, signal) => {
        if (timedOut) return
        let output = chunks.join("")
        if (code === null && signal !== null) output += `\n[runWorkflowBashAsync terminated by signal=${signal}]`
        finish({ status: code ?? -1, output })
      })
    })
  } finally {
    removeTreeSync(runnerTemp, { maxRetries: 10, retryDelay: 200 })
  }
}
