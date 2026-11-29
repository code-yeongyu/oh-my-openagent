import { describe, expect, test } from "bun:test"
import { join } from "node:path"

// The macOS reader against a pseudo-terminal this test opens itself: the child runs in it and this test process holds
// its master side. No other terminal, app or keychain item is involved; only signatures of running processes are read.

const PROBE = `
const { darwinTerminalPorts } = await import(${JSON.stringify(join(import.meta.dir, "darwin.ts"))})
const { darwinNative } = await import(${JSON.stringify(join(import.meta.dir, "darwin-native.ts"))})
const ports = darwinTerminalPorts(await darwinNative(), {}, process.getuid())
const terminal = await ports.controllingTerminal()
const walk = await ports.walk()
console.log(JSON.stringify({
  terminal: terminal && { tty: terminal.tty, kind: terminal.kind, foreground: terminal.foreground_pgid === ports.caller.pgid, leader: terminal.leader?.pid },
  stdio: await ports.stdioOnTerminal(),
  holders: terminal === null ? null : await ports.holders(terminal),
  walk: walk === "unreadable" ? walk : walk.map((node) => ({ pid: node.pid, root: node.root, signed: node.executable !== null })),
}))
`

describe.skipIf(process.platform !== "darwin")("the macOS terminal ports", () => {
  test("#given a child in a pty this test holds #then the reader names the ttys, the foreground, the stdio and this process as a holder", async () => {
    let output = ""
    const decoder = new TextDecoder()
    const child = Bun.spawn([process.execPath, "-e", PROBE], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR },
      terminal: { cols: 400, rows: 24, data: (_terminal, chunk) => void (output += decoder.decode(chunk)) },
    })
    expect(await child.exited).toBe(0)
    const line = output.split(/\r?\n/).find((entry) => entry.startsWith("{"))
    if (line === undefined) throw new Error(`the probe printed no answer: ${output}`)
    const answer = JSON.parse(line)
    console.log(JSON.stringify(answer))
    expect(answer.terminal).toMatchObject({ kind: "pty", foreground: true })
    expect(answer.terminal.tty).toMatch(/^\/dev\/ttys\d{3}$/)
    expect(answer.stdio).toBe(true)
    expect(answer.holders.map((holder: { pid: number }) => holder.pid)).toContain(process.pid)
    expect(answer.walk.at(-1)).toMatchObject({ pid: 1, root: true })
  })
})
