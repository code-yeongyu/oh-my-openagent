import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The shipped Linux reader and host list inside a real terminal emulator: xterm runs the probe in its own pty under a
// virtual display, so the holder the check reads is the emulator itself, not this test. Runs where xvfb-run and xterm
// are installed (the whole-run box installs both); elsewhere there is no emulator to read.

const XVFB_RUN = Bun.which("xvfb-run")
const XTERM = Bun.which("xterm")

const PROBE = `
const env = { ...process.env }
for (const marker of ["CI", "AI_AGENT", "PI_CODING_AGENT"]) delete env[marker]
const { linuxTerminalPorts } = await import(${JSON.stringify(join(import.meta.dir, "linux.ts"))})
const { classifyTerminal } = await import(${JSON.stringify(join(import.meta.dir, "..", "check.ts"))})
const { TERMINAL_HOSTS } = await import(${JSON.stringify(join(import.meta.dir, "..", "hosts.ts"))})
await Bun.write(process.argv[2], JSON.stringify(await classifyTerminal(linuxTerminalPorts(env), TERMINAL_HOSTS)))
`

describe.skipIf(process.platform !== "linux" || XVFB_RUN === null || XTERM === null)(
  "a real Linux terminal emulator",
  () => {
    test("#given xterm holding the pty of a process that runs the check #then the shipped list admits it as xterm", async () => {
      const dir = mkdtempSync(join(tmpdir(), "terminal-check-xterm-"))
      try {
        const answer = join(dir, "answer.json")
        const probe = join(dir, "probe.ts")
        await Bun.write(probe, PROBE)
        const env = { ...process.env }
        for (const marker of ["CI", "AI_AGENT", "PI_CODING_AGENT"]) delete env[marker]
        const child = Bun.spawn([XVFB_RUN ?? "", "-a", XTERM ?? "", "-e", process.execPath, probe, answer], {
          env,
          stdout: "ignore",
          stderr: "ignore",
        })
        const exited = await Promise.race([
          child.exited,
          Bun.sleep(60_000).then(() => {
            child.kill()
            throw new Error("xterm under xvfb-run did not exit within 60 s")
          }),
        ])
        expect(exited).toBe(0)
        expect(JSON.parse(readFileSync(answer, "utf8"))).toMatchObject({
          admitted: true,
          destination: { host: { identity: "linux_file:/usr/bin/xterm" } },
        })
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }, 90_000)
  },
)
