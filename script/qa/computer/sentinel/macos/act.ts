// Give cargo and its test binary a private process group so a console loss stops both.
export class Act {
  readonly ended: Promise<number>
  private readonly pid: number
  private stopped = false

  constructor(command: readonly string[], env: Readonly<Record<string, string>>) {
    const child = Bun.spawn([...command], {
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "inherit",
      detached: true,
    })
    this.pid = child.pid
    this.ended = this.follow(child.stdout, child.exited)
  }

  private async follow(output: ReadableStream<Uint8Array>, exited: Promise<number>): Promise<number> {
    // The test binary inherits stdout and can outlive cargo.
    try {
      for await (const chunk of output) process.stdout.write(chunk)
    } catch (error) {
      this.kill()
      throw error
    } finally {
      await exited
      this.stopped = true
    }
    return exited
  }

  kill(): void {
    if (this.stopped) return
    try {
      process.kill(-this.pid, "SIGKILL")
    } catch (error) {
      // The group ended and its last output is still being read.
      if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error
    }
    this.stopped = true
  }
}
