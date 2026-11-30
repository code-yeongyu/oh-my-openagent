import { spawn } from "node:child_process"
import { existsSync } from "../fs/resilient"
import { win32 } from "node:path"
import { GitAbortedError, GitNotFoundError, GitTimeoutError } from "./errors"
import { memoryGitEnvironment } from "./exec-environment"
import { holdGitActivityShared } from "./git-activity-lock"
import { recordGitTimeout } from "./timeout-diagnostics"

export interface GitExecOptions {
  cwd: string
  timeoutMs: number
  env?: NodeJS.ProcessEnv
  stdin?: string | Buffer
  /** Stops the git process (SIGTERM, so git removes its own lock and temp files) and rejects. */
  signal?: AbortSignal
  /** After a timeout's SIGTERM, how long git gets to exit before SIGKILL (default GIT_KILL_GRACE_MS). */
  killGraceMs?: number
  /** After git exits normally, how long to wait for its pipes to close (default GIT_EXIT_DRAIN_MS). */
  exitDrainMs?: number
  /**
   * POSIX only: run git in its own process group and send the timeout/abort signals to the whole group,
   * so the git processes it starts (`pack-objects` under `repack`) stop with it (#15429). Off by default:
   * a commit's post-commit hook backgrounds the mirror push, which must outlive a stopped commit.
   */
  processGroup?: boolean
}

// A timed-out git first gets SIGTERM, on which it removes its own lock and temp files; SIGKILL
// follows only if it is still running after this grace. Killing outright stranded a HEAD.lock
// when a slow `git commit` was killed right after updating HEAD (omo #10199 field incident).
export const GIT_KILL_GRACE_MS = 10_000

// A hook's background child can inherit git's stdout/stderr and hold them open long after git has
// exited, so `close` may never come while it lives. Git's own output is written before it exits;
// this bounded drain only catches the last buffered chunks (omo #10199 review LOW 1).
export const GIT_EXIT_DRAIN_MS = 2_000

export interface GitExecResult {
  code: number
  stdout: string
  stderr: string
  /** Raw stdout for byte-framed output (`git cat-file --batch`); injected execs may omit it. */
  stdoutBytes?: Buffer
  /** How the child ended, so a silent non-zero exit can be told apart from an external kill (#11943). */
  termination?: GitTermination
}

export interface GitTermination {
  readonly signal: NodeJS.Signals | null
  readonly elapsedMs: number
}

export interface GitExec {
  run(argv: readonly string[], options: GitExecOptions): Promise<GitExecResult>
}

export interface NodeGitExecRuntime {
  platform?: NodeJS.Platform
  runCommand?: (
    executable: string,
    argv: readonly string[],
    options: GitExecOptions,
    environment: NodeJS.ProcessEnv,
    platform?: NodeJS.Platform,
  ) => Promise<GitExecResult>
}

const WINDOWS_GIT_CANDIDATES = [
  ["ProgramFiles", ["Git", "cmd", "git.exe"]],
  ["ProgramW6432", ["Git", "cmd", "git.exe"]],
  ["ProgramFiles(x86)", ["Git", "cmd", "git.exe"]],
  ["LOCALAPPDATA", ["Programs", "Git", "cmd", "git.exe"]],
] as const

function environmentValue(environment: NodeJS.ProcessEnv, name: string): string | undefined {
  for (const [key, value] of Object.entries(environment)) {
    if (key.toLowerCase() !== name.toLowerCase() || value === undefined) continue
    const trimmed = value.trim()
    if (trimmed.length > 0) return trimmed
  }
  return undefined
}

function windowsGitExecutables(environment: NodeJS.ProcessEnv): string[] {
  const seen = new Set<string>()
  const candidates: string[] = []

  for (const [environmentName, pathParts] of WINDOWS_GIT_CANDIDATES) {
    const root = environmentValue(environment, environmentName)
    if (root === undefined || !/^[A-Za-z]:[\\/]/.test(root)) continue

    const candidate = win32.join(root, ...pathParts)
    const normalizedCandidate = win32.normalize(candidate).toLowerCase()
    if (seen.has(normalizedCandidate)) continue
    seen.add(normalizedCandidate)
    candidates.push(candidate)
  }

  return candidates
}

function isGitNotFoundFromEnoent(error: unknown): error is GitNotFoundError {
  if (!(error instanceof GitNotFoundError) || !(error.cause instanceof Error)) return false
  return (error.cause as NodeJS.ErrnoException).code === "ENOENT"
}

async function runGitCommand(
  executable: string,
  argv: readonly string[],
  options: GitExecOptions,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<GitExecResult> {
  const activity = await holdGitActivityShared(options.cwd)
  try {
    return await spawnGitCommand(executable, argv, options, environment, activity?.fd, platform !== "win32")
  } finally {
    await activity?.release()
  }
}

const OWNER_ONLY_EXEC = 'umask 077 && exec "$0" "$@"'
const SHELL_COMMAND_NOT_FOUND = 127

function spawnGitCommand(
  executable: string,
  argv: readonly string[],
  options: GitExecOptions,
  environment: NodeJS.ProcessEnv,
  activityFd: number | undefined,
  ownerOnly: boolean,
): Promise<GitExecResult> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const hasStdin = options.stdin !== undefined
    const ownGroup = options.processGroup === true && process.platform !== "win32"
    // git.exe is a console-subsystem binary: without windowsHide every memory auto-commit and
    // sync allocates a fresh console window that Windows foregrounds, stealing the user's focus
    // (#8501). Inert on posix, load-bearing on win32 - do not drop it.
    // #15472: git creates objects, refs, the index and checked-out files under the process umask, so a
    // memory store would be readable by others under the usual 022. On POSIX git runs under umask 077 through a
    // shell that execs it in place (same pid, same signals); win32 has no such modes.
    const child = spawn(
      ownerOnly ? "/bin/sh" : executable,
      ownerOnly ? ["-c", OWNER_ONLY_EXEC, executable, ...argv] : [...argv],
      {
        cwd: options.cwd,
        env: environment,
        shell: false,
        // fd 3 carries the git-activity lock into git and every process it starts (omo #10322).
        stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe", ...(activityFd === undefined ? [] : [activityFd])],
        windowsHide: true,
        detached: ownGroup,
      },
    )
    const stop = (signal: NodeJS.Signals): void => {
      if (ownGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, signal)
          return
        } catch {
          // The group is gone or unreachable; fall through to the direct child.
        }
      }
      child.kill(signal)
    }
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let settled = false
    let timedOut = false
    let exitDrain: ReturnType<typeof setTimeout> | undefined

    let killTimer: ReturnType<typeof setTimeout> | undefined
    const timer = setTimeout(() => {
      timedOut = true
      recordGitTimeout(environment, child.pid, argv, options.cwd, options.timeoutMs)
      stop("SIGTERM")
      killTimer = setTimeout(() => stop("SIGKILL"), options.killGraceMs ?? GIT_KILL_GRACE_MS)
    }, options.timeoutMs)
    let aborted = false
    const onAbort = () => {
      aborted = true
      stop("SIGTERM")
    }
    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener("abort", onAbort, { once: true })

    child.stdout!.on("data", (chunk: Buffer) => stdout.push(chunk))
    child.stderr!.on("data", (chunk: Buffer) => stderr.push(chunk))
    // An unlistened stdin 'error' would crash the process (#11129). EPIPE means git exited before
    // reading all of its stdin (a bad path, a held index.lock), which git's own exit code already
    // reports. Any other stdin error is recorded and reported in the result's stderr.
    let stdinError: NodeJS.ErrnoException | undefined
    const stdin = hasStdin ? child.stdin : null
    if (stdin) {
      stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") stdinError = error
      })
      stdin.end(options.stdin)
    }
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      clearTimeout(exitDrain)
      options.signal?.removeEventListener("abort", onAbort)
      if (error.code === "ENOENT") {
        // spawn reports ENOENT for a missing cwd as much as for a missing git binary. A fresh
        // memory identity has no repo dir yet, and calling that "git not found on PATH" surfaced a
        // bogus extension error on every first session. Behave like git itself: report the absent
        // cwd as exit 128 so head() reads it as no-repo-yet, and reserve GitNotFoundError for a cwd
        // that exists while the binary genuinely cannot spawn.
        if (!existsSync(options.cwd)) {
          resolve({
            code: 128,
            stdout: "",
            stderr: `fatal: cannot change to '${options.cwd}': No such file or directory`,
          })
          return
        }
        reject(new GitNotFoundError({ cause: error }))
      } else reject(error)
    })
    const settleWithResult = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearTimeout(killTimer)
      clearTimeout(exitDrain)
      options.signal?.removeEventListener("abort", onAbort)
      if (aborted) {
        reject(new GitAbortedError(argv))
        return
      }
      if (timedOut) {
        reject(new GitTimeoutError(argv, options.timeoutMs))
        return
      }
      const stdoutBytes = Buffer.concat(stdout)
      if (ownerOnly && code === SHELL_COMMAND_NOT_FOUND && stdoutBytes.length === 0) {
        const missing: NodeJS.ErrnoException = new Error(`spawn ${executable} ENOENT`)
        missing.code = "ENOENT"
        reject(new GitNotFoundError({ cause: missing }))
        return
      }
      resolve({
        code: code ?? 1,
        stdout: stdoutBytes.toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8") + describeStdinError(stdinError),
        stdoutBytes,
        termination: { signal, elapsedMs: Date.now() - startedAt },
      })
    }
    // Git has exited even while a hook it started still holds its stdout/stderr open, so `close`
    // may never come. A stopped git (timeout or abort) settles at once; a git that finished
    // normally settles on `close`, or with what it wrote once the bounded drain runs out.
    child.on("exit", (code, signal) => {
      if (settled) return
      if (timedOut || aborted) {
        settled = true
        clearTimeout(timer)
        clearTimeout(killTimer)
        options.signal?.removeEventListener("abort", onAbort)
        reject(aborted ? new GitAbortedError(argv) : new GitTimeoutError(argv, options.timeoutMs))
        return
      }
      clearTimeout(timer)
      exitDrain = setTimeout(() => {
        // Still open past the drain: a hook child holds them. Destroy them so it cannot keep us.
        child.stdout!.destroy()
        child.stderr!.destroy()
        settleWithResult(code, signal)
      }, options.exitDrainMs ?? GIT_EXIT_DRAIN_MS)
    })
    child.on("close", (code, signal) => settleWithResult(code, signal))
  })
}

// Any index-reading command (`status`, `add`, `diff`), not only commit, starts the builtin fsmonitor
// daemon when a user's config enables it; the daemon then outlives git, holds the activity fd and
// keeps the repo busy (#10391). Command-line `-c` outranks every config file and reaches hooks too.
const NO_FSMONITOR = ["-c", "core.fsmonitor=false"] as const

export function createNodeGitExec(runtime: NodeGitExecRuntime = {}): GitExec {
  const platform = runtime.platform ?? process.platform
  const runCommand = runtime.runCommand ?? runGitCommand

  return {
    async run(callerArgv, options) {
      const argv = [...NO_FSMONITOR, ...callerArgv]
      // Never the caller's raw environment: an inherited GIT_CONFIG_* or GIT_DIR would redirect this git (#12354).
      const environment = memoryGitEnvironment(options.env ?? process.env, platform)
      try {
        return await runCommand("git", argv, options, environment, platform)
      } catch (error) {
        if (platform !== "win32" || !isGitNotFoundFromEnoent(error)) throw error

        for (const fallback of windowsGitExecutables(environment)) {
          try {
            return await runCommand(fallback, argv, options, environment, platform)
          } catch (fallbackError) {
            if (isGitNotFoundFromEnoent(fallbackError)) continue
            throw fallbackError
          }
        }

        throw error
      }
    },
  }
}

function describeStdinError(error: NodeJS.ErrnoException | undefined): string {
  return error === undefined ? "" : `\nomo: git stdin was not fully delivered (${error.code ?? error.message})\n`
}
