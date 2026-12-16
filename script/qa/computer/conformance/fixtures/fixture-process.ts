import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { type FixtureReport, readFixtureReport } from "./fixture-report.ts"

const LINE_DEADLINE_MS = 30_000

export class FixtureProcess {
  private readonly lines: string[] = []
  private readonly waiters: Array<() => void> = []
  private ended = false
  private windowPid: number

  private constructor(
    private readonly child: Bun.Subprocess<"pipe", "pipe", "inherit">,
    private readonly reportPath: string,
  ) {
    this.windowPid = child.pid
    void this.pump()
  }

  static async start(command: readonly string[], reportPath: string, sabotage: string): Promise<FixtureProcess> {
    // Profile data of a fixture lives in this run's directory, which the self-test removes. WebKitGTK keys its data and
    // cache homes on the program name even when ephemeral, and AppKit writes the bundle's defaults plist through
    // CoreFoundation, so the XDG homes and CFFIXED_USER_HOME (CoreFoundation's home override) move there too.
    const profile = join(dirname(reportPath), "profile")
    const env = {
      ...process.env,
      CONFORMANCE_FIXTURE_SABOTAGE: sabotage,
      CONFORMANCE_FIXTURE_DATA_DIR: profile,
      XDG_DATA_HOME: join(profile, "data"),
      XDG_CACHE_HOME: join(profile, "cache"),
      XDG_CONFIG_HOME: join(profile, "config"),
      CFFIXED_USER_HOME: join(profile, "home"),
    }
    const child = Bun.spawn([...command, "--report", reportPath], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
      env,
    })
    const fixture = new FixtureProcess(child, reportPath)
    // A supervisor can outlive the window host to check cleanup. Probe the host, not its supervisor.
    const ready = await fixture.expect((line) => /^READY pid=[1-9]\d*$/.test(line), "READY pid=<pid>")
    fixture.windowPid = Number(ready.slice("READY pid=".length))
    return fixture
  }

  report(): FixtureReport {
    return readFixtureReport(this.reportPath)
  }

  get pid(): number {
    return this.windowPid
  }

  reportText(): string {
    return readFileSync(this.reportPath, "utf8")
  }

  async send(line: string): Promise<void> {
    this.child.stdin.write(`${line}\n`)
    this.child.stdin.flush()
    const answer = await this.expect(
      (received) => received === `OK ${line}` || received.startsWith("ERR "),
      `OK ${line}`,
    )
    if (answer !== `OK ${line}`) throw new Error(`fixture answered ${JSON.stringify(answer)} to ${JSON.stringify(line)}`)
  }

  async stop(): Promise<void> {
    if (!this.ended) {
      this.child.stdin.write("quit\n")
      this.child.stdin.end()
    }
    const deadline = Promise.withResolvers<"deadline">()
    const timer = setTimeout(() => deadline.resolve("deadline"), LINE_DEADLINE_MS)
    const exited = await Promise.race([this.child.exited, deadline.promise])
    clearTimeout(timer)
    if (exited === "deadline") {
      this.child.kill("SIGKILL")
      await this.child.exited
      throw new Error(`fixture did not exit within ${LINE_DEADLINE_MS} ms of quit`)
    }
    if (exited !== 0) throw new Error(`fixture exited with code ${exited}`)
  }

  private async pump(): Promise<void> {
    const decoder = new TextDecoder()
    let pending = ""
    for await (const chunk of this.child.stdout) {
      pending += decoder.decode(chunk, { stream: true })
      const parts = pending.split("\n")
      pending = parts.pop() ?? ""
      this.lines.push(...parts.map((part) => part.replace(/\r$/, "")))
      this.wake()
    }
    this.ended = true
    this.wake()
  }

  private wake(): void {
    for (const waiter of this.waiters.splice(0)) waiter()
  }

  private async expect(matches: (line: string) => boolean, wanted: string): Promise<string> {
    const deadline = Date.now() + LINE_DEADLINE_MS
    for (;;) {
      const index = this.lines.findIndex(matches)
      if (index >= 0) return this.lines.splice(0, index + 1)[index] ?? ""
      if (this.ended) throw new Error(`fixture closed its output before ${JSON.stringify(wanted)}`)
      const left = deadline - Date.now()
      if (left <= 0) {
        const seen = this.lines.slice(-3).map((seenLine) => JSON.stringify(seenLine)).join(", ")
        throw new Error(`no ${JSON.stringify(wanted)} from the fixture within ${LINE_DEADLINE_MS} ms (last lines: ${seen || "none"})`)
      }
      const { promise, resolve } = Promise.withResolvers<undefined>()
      const wake = () => resolve(undefined)
      this.waiters.push(wake)
      const timer = setTimeout(wake, left)
      await promise
      clearTimeout(timer)
    }
  }
}
