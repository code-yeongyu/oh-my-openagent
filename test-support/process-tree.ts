import { type ChildProcess, spawn } from "node:child_process"

// A test deadline that lands inside execFileSync kills only the direct child. With `shell: true` on Windows that
// is cmd.exe, while the command's own process (npm's node) keeps running with the fixture as its cwd, and Windows
// refuses to remove a directory a live process uses as its cwd: the cleanup fails with EBUSY (#16444).
// runProcessTree owns the deadline instead: it kills the whole tree, and it settles only once every process that
// inherited stdout/stderr has exited, so a cleanup that follows never races a survivor.

const RELEASE_GRACE_MS = 5_000

export type ProcessTreeResult = {
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  /** Every process holding stdout/stderr exited; false only when one outlived the tree kill's grace. */
  readonly released: boolean
}

export function runToCompletion(command: string, args: readonly string[]): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      const proc = spawn(command, args, { stdio: "ignore", windowsHide: true })
      proc.once("error", () => resolve(false))
      proc.once("close", (code) => resolve(code === 0))
    } catch {
      resolve(false)
    }
  })
}

/** Kills the child and its descendants: its process group on POSIX (spawn it `detached`), `taskkill /T` on Windows. */
export async function killProcessTree(child: ChildProcess): Promise<void> {
  if (child.pid === undefined) return
  if (process.platform === "win32") {
    if (await runToCompletion("taskkill", ["/pid", String(child.pid), "/T", "/F"])) return
  } else {
    try {
      process.kill(-child.pid, "SIGKILL")
      return
    } catch {
      // Not a group leader, or already gone: fall back to the child alone.
    }
  }
  try {
    child.kill("SIGKILL")
  } catch {
    // Already exited.
  }
}

export function runProcessTree(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string
    readonly env?: Readonly<Record<string, string>>
    readonly shell?: true
    readonly deadline: AbortSignal
  },
): Promise<ProcessTreeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      shell: options.shell ?? false,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    })
    const stdout: string[] = []
    const stderr: string[] = []
    let timedOut = false
    let settled = false
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    const settle = (): boolean => {
      if (settled) return false
      settled = true
      clearTimeout(graceTimer)
      options.deadline.removeEventListener("abort", onDeadline)
      return true
    }
    const finish = (status: number | null, signal: NodeJS.Signals | null, released: boolean) => {
      if (settle()) resolve({ status, signal, stdout: stdout.join(""), stderr: stderr.join(""), timedOut, released })
    }
    function onDeadline() {
      timedOut = true
      void killProcessTree(child).then(() => {
        if (settled) return
        graceTimer = setTimeout(() => {
          child.stdout?.destroy()
          child.stderr?.destroy()
          finish(child.exitCode, child.signalCode, false)
        }, RELEASE_GRACE_MS)
      })
    }
    child.stdout?.setEncoding("utf8")
    child.stderr?.setEncoding("utf8")
    child.stdout?.on("data", (chunk: string) => stdout.push(chunk))
    child.stderr?.on("data", (chunk: string) => stderr.push(chunk))
    child.once("error", (error) => {
      if (settle()) reject(error)
    })
    // "close" waits for EOF on stdout/stderr, which arrives only when the last process holding them has exited.
    child.once("close", (status, signal) => finish(status, signal, true))
    if (options.deadline.aborted) onDeadline()
    else options.deadline.addEventListener("abort", onDeadline, { once: true })
  })
}
