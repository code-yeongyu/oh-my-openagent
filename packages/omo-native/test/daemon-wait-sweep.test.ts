import { expect, test } from "bun:test"
import { runDaemonCommand } from "../bin/lib/daemon.js"
import { capture, endpoint, scriptedEngine } from "./daemon-test-support"

const a = endpoint("a.sock", { pid: 101 })
const b = endpoint("b.sock", { pid: 202 })
const gone = (socket: string) => endpoint(socket, { reachable: false, generations: [] })
const reply = (body: unknown) => ({ exitCode: 0, stdout: JSON.stringify(body) })

for (const mode of ["--force", "--drain"] as const) {
  test(`#given A exited #when A restarts while ${mode} awaits B #then B's exit cannot certify A`, async () => {
    const events: string[] = []
    const stdout = capture()
    const back = endpoint(a.socket, { pid: 303, generation: 2 })
    let time = 0
    const engine = scriptedEngine((args) => {
      const socket = args[args.indexOf("--socket") + 1]
      if (args[1] === "stop") {
        const host = socket === a.socket ? a : b
        return reply({ action: "stopped_all", stopped: host.generations, unproven: [] })
      }
      if (args.includes("--all")) {
        return reply({ endpoints: events.length ? [back, gone(b.socket)] : [a, b] })
      }
      if (socket === a.socket) {
        if (events.includes("A back")) return reply(back)
        events.push("A exits")
      } else if (!time) {
        events.push("waiting for B")
        return reply(b)
      } else events.push("B exits")
      return reply(gone(socket))
    })
    const code = await runDaemonCommand(["stop", "--all", mode, "--wait", ...(mode === "--force" ? ["--json"] : [])], {
      engine,
      env: {},
      platform: mode === "--force" ? "win32" : "linux",
      pluginRoot: "/missing",
      agentDir: "/isolated",
      stdout,
      stderr: capture(),
      now: () => time,
      pause: (ms: number) => {
        events.push("A back")
        time += ms
      },
    })

    expect(events).toEqual(["A exits", "waiting for B", "A back", "B exits"])
    expect(code).toBe(3)
    if (mode === "--force") {
      const [first, second] = JSON.parse(stdout.text()).endpoints
      expect(first).toMatchObject({ socket: a.socket, state: "refused" })
      expect(first.exited).toBeUndefined()
      expect(second).toMatchObject({ socket: b.socket, state: "exited" })
    } else {
      expect(stdout.text()).toContain("a.sock: refused")
      expect(stdout.text()).toContain("b.sock: drained")
    }
    expect(engine.calls.filter(({ args }) => args[1] === "stop")).toHaveLength(2)
  })
}
