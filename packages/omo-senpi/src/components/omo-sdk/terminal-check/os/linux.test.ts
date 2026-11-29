import { describe, expect, test } from "bun:test"
import { realpathSync } from "node:fs"
import { join } from "node:path"

// The Linux reader against a pseudo-terminal this test opens itself: the child runs in it, and this test process holds
// its master side. No other terminal and no process outside this test is involved.

const PROBE = `
const { linuxTerminalPorts } = await import(${JSON.stringify(join(import.meta.dir, "linux.ts"))})
const ports = linuxTerminalPorts({})
const terminal = await ports.controllingTerminal()
const holders = terminal === null ? [] : await ports.holders(terminal)
const walk = await ports.walk()
console.log(JSON.stringify({
  tty: terminal?.tty, kind: terminal?.kind, foreground: terminal?.foreground_pgid === ports.caller.pgid,
  stdio: await ports.stdioOnTerminal(), holders, walkPids: walk === "unreadable" ? walk : walk.map((node) => node.pid),
}))
`

async function probeInOwnPty(): Promise<Record<string, unknown>> {
  let output = ""
  const decoder = new TextDecoder()
  const child = Bun.spawn([process.execPath, "-e", PROBE], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    terminal: { cols: 200, rows: 24, data: (_terminal, chunk) => void (output += decoder.decode(chunk)) },
  })
  expect(await child.exited).toBe(0)
  const line = output.split(/\r?\n/).find((entry) => entry.startsWith("{"))
  if (line === undefined) throw new Error(`the probe printed no answer: ${output}`)
  return JSON.parse(line)
}

describe.skipIf(process.platform !== "linux")("the Linux terminal ports", () => {
  test("#given a child in a pty this test holds #then the reader names the pty, the foreground, the stdio and this process as its one holder", async () => {
    const answer = await probeInOwnPty()
    expect(answer).toMatchObject({ kind: "pty", foreground: true, stdio: true })
    expect(answer.tty).toMatch(/^\/dev\/pts\/\d+$/)
    expect(answer.holders).toEqual([
      expect.objectContaining({
        pid: process.pid,
        executable: { kind: "linux_file", path: realpathSync(process.execPath), root_owned: expect.any(Boolean) },
      }),
    ])
  })
})
