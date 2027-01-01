import { spawn } from "node:child_process"

const NEWLINE = 0x0a
const STDERR_TAIL_BYTES = 4096
/** How long the output of an engine that ended may still arrive before it is given up. */
const LAST_OUTPUT_MS = 250

interface EngineCommand {
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string
  /** The child's whole environment. Omitted, it inherits this process's. */
  readonly env?: NodeJS.ProcessEnv
}

export interface EngineExit {
  readonly reason: string
  /** It ended by itself and without a fault, so it had closed its session. */
  readonly isClean: boolean
}

interface ProcessEvents {
  /** The most bytes one line may hold, read for every chunk because the handshake raises it. */
  readonly maxLineBytes: () => number
  readonly onLine: (line: Uint8Array) => void
  readonly onOversizedLine: () => void
  /** Called once, after every line the process wrote. */
  readonly onExit: (exit: EngineExit) => void
}

export interface EngineProcess {
  readonly pid: number | undefined
  readonly exited: Promise<void>
  write(line: string): void
  /** Ends stdin. The engine cancels the call it is running, gives the desktop back, closes its session and exits. */
  end(): void
  /** Stops the process at once and drops whatever it still had to say. */
  kill(): void
}

/** One child process: bounded lines from its stdout, a bounded stderr tail and one exit. */
export function spawnEngine({ command, args = [], cwd, env }: EngineCommand, events: ProcessEvents): EngineProcess {
  const child = spawn(command, [...args], { cwd, env, stdio: "pipe", windowsHide: true })
  let pending: Buffer[] = []
  let pendingBytes = 0
  let killed = false
  let stderr = Buffer.alloc(0)
  let failure = ""

  function kill() {
    if (killed) return
    killed = true
    child.kill("SIGKILL")
    dropOutput()
  }

  /** A process the engine started can hold these pipes open, which would delay `close` past the exit. */
  function dropOutput() {
    child.stdout.destroy()
    child.stderr.destroy()
  }

  child.stdout.on("data", (chunk: Buffer) => {
    let rest = chunk
    while (!killed) {
      const newline = rest.indexOf(NEWLINE)
      const part = newline < 0 ? rest : rest.subarray(0, newline)
      pendingBytes += part.length
      if (pendingBytes > events.maxLineBytes()) return events.onOversizedLine()
      pending.push(part)
      if (newline < 0) return
      const line = Buffer.concat(pending)
      pending = []
      pendingBytes = 0
      rest = rest.subarray(newline + 1)
      events.onLine(line)
    }
  })
  // Drained so an engine that logs a lot never blocks on a full pipe.
  child.stderr.on("data", (chunk: Buffer) => {
    stderr = Buffer.concat([stderr, chunk]).subarray(-STDERR_TAIL_BYTES)
  })
  // The exit that follows a broken pipe ends the calls; this keeps the write error for its message.
  child.stdin.on("error", (error) => {
    failure ||= `stdin: ${error.message}`
  })

  const exited = new Promise<void>((resolve) => {
    let done = false
    const finish = (reason: string, isClean: boolean) => {
      if (done) return
      done = true
      events.onExit({ reason, isClean })
      resolve()
    }
    child.on("error", (error) => {
      failure ||= error.message
      // A command that never started has no exit to wait for.
      if (child.pid === undefined) finish(`The engine did not start: ${error.message}`, false)
    })
    let lastOutput: NodeJS.Timeout | undefined
    child.on("exit", () => {
      lastOutput = setTimeout(dropOutput, LAST_OUTPUT_MS)
    })
    child.on("close", (code, signal) => {
      clearTimeout(lastOutput)
      const detail = [failure, stderr.toString("utf8").trim()].filter(Boolean).join("; ")
      finish(`The engine exited (${signal ?? `code ${code}`})${detail && `: ${detail}`}`, code === 0)
    })
  })

  return {
    pid: child.pid,
    exited,
    write: (line) => void child.stdin.write(line),
    end: () => void child.stdin.end(),
    kill,
  }
}
