import { spawn, type ChildProcess } from "node:child_process"
import type { Readable } from "node:stream"
import { existsSync } from "node:fs"
import { lstat } from "node:fs/promises"
import { IsolationUnavailableError } from "../backend"

const DEFAULT_GIT_TIMEOUT_MS = 120_000

export async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false
    throw error
  }
}

export class GitCommandError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly cwd: string,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(`git ${args.join(" ")} failed (${exitCode}): ${stderr}`)
    this.name = "GitCommandError"
  }
}
export class GitCommandTimeoutError extends GitCommandError {
  constructor(
    args: readonly string[],
    cwd: string,
    readonly timeoutMs: number,
  ) {
    super(args, cwd, 124, `git timed out after ${timeoutMs}ms`)
    this.name = "GitCommandTimeoutError"
  }
}
export interface GitOptions {
  cwd: string
  env?: Record<string, string | undefined>
  signal?: AbortSignal
  /** Maximum command lifetime before the full Git process tree is terminated. */
  timeoutMs?: number
  input?: string | Buffer
  allowedExitCodes?: readonly number[]
  maxOutputBytes?: number
  outputLimitError?: () => Error
  /** Observes the spawned process (tests use it to signal git by pid). */
  onSpawn?: (child: ChildProcess) => void
}

// git runs "!" aliases and hooks through a shell, so its helpers are
// grandchildren. Killing only the direct child leaves them writing into the
// inherited pipes; on POSIX the child leads its own process group so the whole
// tree goes down together. win32 has no process groups: the alias shell and
// its writers survive a direct kill, keep the drained pipes open and hold
// their working directory, so the whole spawned tree is terminated instead.
// No dead-child guard: the survivors can outlive their leader (a killed git
// leaves alias shells behind), and they are exactly what must die. POSIX group
// kill still reaches them; the win32 taskkill shot only lands while the
// leader lives, so the drain grace in runGit covers the rest.
async function killTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return
  const killDirect = () => {
    try {
      child.kill("SIGKILL")
    } catch (error) {
      if (error instanceof Error) return
      throw error
    }
  }
  if (process.platform !== "win32") {
    // POSIX: the child leads its own process group; a group that already died
    // leaves nothing worth killing, so the ESRCH fall-through is a plain kill.
    try {
      process.kill(-child.pid, "SIGKILL")
      return
    } catch (error) {
      if (!(error instanceof Error)) throw error
      killDirect()
    }
    return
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
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      killer.once("error", () => finish(true))
      killer.once("close", (code) => finish(code !== 0))
    } catch {
      finish(true)
    }
  })
}

/** The system answers ENOENT for a missing program and for a missing working folder alike. */
function spawnFailure(error: unknown, args: readonly string[], cwd: string): unknown {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) return error
  if (!existsSync(cwd)) return new GitCommandError(args, cwd, 128, `the folder ${cwd} does not exist`)
  return new IsolationUnavailableError("git not on PATH")
}

/** Drain both pipes concurrently; reject before retaining output beyond the budget. */
export async function runGit(
  args: string[],
  options: GitOptions,
): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  options.signal?.throwIfAborted()
  let child
  try {
    child = spawn("git", args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env },
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      signal: options.signal,
      detached: process.platform !== "win32",
    })
    options.onSpawn?.(child)
    if (options.input !== undefined) {
      if (child.stdin === null) throw new TypeError("spawned Git process is missing its piped stdin")
      child.stdin.end(typeof options.input === "string" ? options.input : new Uint8Array(options.input))
    }
  } catch (error) {
    throw spawnFailure(error, args, options.cwd)
  }
  // A child that dies mid-write must surface as a failure, not an EPIPE crash.
  child.stdin?.on("error", () => {
    void killTree(child)
  })
  // Drain both pipes concurrently; reject before retaining output beyond the budget.
  let retained = 0
  const collect = (stream: Readable): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      stream.on("data", (chunk: Buffer) => {
        retained += chunk.byteLength
        if (retained > (options.maxOutputBytes ?? Infinity)) {
          reject(options.outputLimitError?.() ?? new Error("Git output exceeds budget"))
          void killTree(child)
          // A grandchild may hold the pipe open past the kill; stop waiting on "end".
          child.stdout?.destroy()
          child.stderr?.destroy()
          return
        }
        chunks.push(chunk)
      })
      stream.on("error", reject)
      stream.on("end", () => resolve(Buffer.concat(chunks)))
      // A force-close after a failing exit drains nothing more; settle with
      // what was kept instead of dangling past the run's own failure.
      stream.once("close", () => resolve(Buffer.concat(chunks)))
    })
  // How long the pipes may take to close on their own after the child died
  // failing; a normal drain closes them in milliseconds, so this only fires
  // when survivors hold the handles.
  const PIPE_DRAIN_GRACE_MS = 1_000
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  let timeoutError: GitCommandTimeoutError | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  const exited = new Promise<number>((resolve, reject) => {
    // Node reports a missing executable through the async "error" event, so the
    // spawn try/catch above cannot see it; classify it here.
    child.once("error", (error) => {
      reject(spawnFailure(error, args, options.cwd))
    })
    // "close" waits for every stdio pipe to close, and git's "!" alias shells
    // inherit them. When git itself dies first — a kill of git alone (win32
    // TerminateProcess has no tree semantics) leaves those survivors alive and
    // holding the handles — "close" stays pending for as long as they live and
    // the run hangs past its own child's death. A dead git has already failed
    // on a signal death or a disallowed code, so settle at "exit": kill what
    // still runs of the tree, and force-close the pipes if they have not
    // drained by the end of the grace.
    let drainGrace: ReturnType<typeof setTimeout> | undefined
    child.once("exit", (code, signal) => {
      if (signal === null && (options.allowedExitCodes ?? [0]).includes(code ?? 0)) return
      void killTree(child)
      drainGrace = setTimeout(() => {
        child.stdin?.destroy()
        child.stdout?.destroy()
        child.stderr?.destroy()
      }, PIPE_DRAIN_GRACE_MS)
    })
    child.once("close", (code, signal) => {
      clearTimeout(drainGrace)
      if (timeoutError !== undefined) return reject(timeoutError)
      // A signal death leaves exitCode null; "null ?? 0" would report success
      // for a killed git and its partial output.
      if (signal !== null)
        return reject(new GitCommandError(args, options.cwd, 128, `git terminated by signal ${signal}`))
      resolve(code ?? 0)
    })
  })
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      const error = new GitCommandTimeoutError(args, options.cwd, timeoutMs)
      timeoutError = error
      void killTree(child).finally(() => {
        child.stdin?.destroy()
        child.stdout?.destroy()
        child.stderr?.destroy()
        reject(error)
      })
    }, timeoutMs)
    timeout.unref()
  })
  const stdoutStream = child.stdout
  const stderrStream = child.stderr
  if (stdoutStream === null || stderrStream === null) throw new TypeError("spawned Git process is missing piped output")
  try {
    const [stdout, stderr, code] = await Promise.all([
      collect(stdoutStream),
      collect(stderrStream),
      Promise.race([exited, deadline]),
    ])
    options.signal?.throwIfAborted()
    if (!(options.allowedExitCodes ?? [0]).includes(code))
      throw new GitCommandError(args, options.cwd, code, stderr.toString())
    return { code, stdout, stderr: stderr.toString() }
  } catch (error) {
    if (!(error instanceof GitCommandTimeoutError)) await killTree(child)
    child.stdout?.destroy()
    child.stderr?.destroy()
    // The teardown kill itself makes `exited` reject with a signal death; that
    // rejection must not displace the caller's error (the typed budget error,
    // for one) on its way out.
    if (error instanceof GitCommandTimeoutError) void exited.catch(() => {})
    else await exited.catch(() => {})
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

// Compatibility for the backend/detachment plumbing, all using the same runner.
export function gitResult(cwd: string, args: string[], input?: Buffer) {
  return runGit(args, { cwd, input, allowedExitCodes: Array.from({ length: 256 }, (_, code) => code) })
}
export async function git(cwd: string, args: string[], input?: Buffer): Promise<Buffer> {
  return (await runGit(args, { cwd, input })).stdout
}
