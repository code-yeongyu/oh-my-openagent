import type { Subprocess } from "bun"

// One native helper process: commands go in on stdin, one JSON object per line comes out on stdout. Control lines
// (`ctl`) are answered to waiters that subscribed before their trigger was sent; every other line is a sentinel event
// handed to the session's recording.

export type ControlLine = Readonly<Record<string, unknown>> & { readonly ctl: string }

const isControl = (value: unknown): value is ControlLine =>
  typeof value === "object" && value !== null && "ctl" in value && typeof value.ctl === "string"

type Waiter = { readonly see: (line: ControlLine) => void; readonly fail: (error: Error) => void }

export class Helper {
  readonly pid: number
  private readonly waiters = new Set<Waiter>()
  private unsent: Error | undefined
  private stderr = ""

  private constructor(
    readonly role: string,
    private readonly process: Subprocess<"pipe", "pipe", "pipe">,
    onEventLine: (line: string) => void,
  ) {
    this.pid = process.pid
    void this.pump(process.stdout, (line) => {
      let value: unknown
      try {
        value = JSON.parse(line)
      } catch {
        onEventLine(line)
        return
      }
      if (isControl(value)) for (const waiter of [...this.waiters]) waiter.see(value)
      else onEventLine(line)
    })
    void this.pump(process.stderr, (line) => {
      if (this.stderr.length < 4_096) this.stderr += `${line}\n`
    })
  }

  static spawn(role: string, command: readonly string[], onEventLine: (line: string) => void): Helper {
    const child = Bun.spawn([...command], { stdin: "pipe", stdout: "pipe", stderr: "pipe" })
    return new Helper(role, child, onEventLine)
  }

  private async pump(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
    const decoder = new TextDecoder()
    let pending = ""
    for await (const chunk of stream) {
      pending += decoder.decode(chunk, { stream: true })
      let newline = pending.indexOf("\n")
      while (newline >= 0) {
        const line = pending.slice(0, newline).trim()
        pending = pending.slice(newline + 1)
        if (line !== "") onLine(line)
        newline = pending.indexOf("\n")
      }
    }
  }

  /** From here on every command is refused with `error`, and so is every reply waited for, now or afterwards. */
  refuse(error: Error): void {
    this.unsent ??= error
    for (const waiter of [...this.waiters]) waiter.fail(this.unsent)
  }

  /** Throws when the helper no longer reads or was told to refuse. A write that fails later refuses all that follows. */
  send(command: string): void {
    if (this.unsent !== undefined) throw this.unsent
    const failed = (cause: unknown): Error => {
      const why = cause instanceof Error ? cause.message : String(cause)
      const shown = command.slice(0, 80)
      return new Error(`${this.role}: could not send "${shown}": ${why}${this.diagnostics()}`, { cause })
    }
    try {
      this.process.stdin.write(`${command}\n`)
      const flushed = this.process.stdin.flush()
      if (flushed instanceof Promise) flushed.catch((cause) => this.refuse(failed(cause)))
    } catch (cause) {
      throw failed(cause)
    }
  }

  /** Subscribe before triggering: the returned promise only sees lines that arrive after this call. */
  next(match: (line: ControlLine) => boolean, timeoutMs: number, what: string): Promise<ControlLine> {
    const reply = new Promise<ControlLine>((resolve, reject) => {
      if (this.unsent !== undefined) return reject(this.unsent)
      const settle = (): void => {
        clearTimeout(timer)
        this.waiters.delete(waiter)
      }
      const waiter: Waiter = {
        see: (line) => {
          if (!match(line)) return
          settle()
          resolve(line)
        },
        fail: (error) => {
          settle()
          reject(error)
        },
      }
      const timer = setTimeout(
        () =>
          waiter.fail(new Error(`${this.role}: waited ${timeoutMs} ms for ${what}, never came${this.diagnostics()}`)),
        timeoutMs,
      )
      this.waiters.add(waiter)
    })
    // Whoever awaits the reply still gets its failure; a run that ended first leaves it unawaited.
    reply.catch(() => undefined)
    return reply
  }

  private diagnostics(): string {
    const exited = this.process.exitCode === null ? "" : ` (exited ${this.process.exitCode})`
    return `${exited}${this.stderr === "" ? "" : `; stderr: ${this.stderr.trim().slice(0, 600)}`}`
  }

  async stop(): Promise<void> {
    if (this.process.exitCode !== null) return
    // End of input is "quit" to every helper. It may fail, or never drain, on a helper that is already going away; only
    // the exit below decides whether the helper stopped.
    Promise.try(() => this.process.stdin.end()).catch(() => undefined)
    const quit = await Promise.race([this.process.exited.then(() => true), Bun.sleep(3_000).then(() => false)])
    if (!quit) {
      this.process.kill(9)
      await this.process.exited
    }
  }

  alive(): boolean {
    try {
      process.kill(this.pid, 0)
      return true
    } catch {
      return false
    }
  }
}
