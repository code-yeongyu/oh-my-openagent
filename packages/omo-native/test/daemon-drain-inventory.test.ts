import { afterEach, describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"

import { runDaemonCommand } from "../bin/lib/daemon.js"
import { capture, type EngineResult, scriptedEngine, workspace } from "./daemon-test-support"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const dead = { socket: null, reachable: false, generations: [], claims_live: 0 }
const host = { ...dead, socket: "rpc.sock", reachable: true, generations: [{ alive: true }] }

function inventory(exitCode: number, ...endpoints: unknown[]) {
  return { exitCode, stdout: JSON.stringify({ endpoints }) }
}

async function stopAll(status: EngineResult, wait = true) {
  const { root, pluginRoot, agentDir } = workspace()
  roots.push(root)
  const stdout = capture()
  const stderr = capture()
  const engine = scriptedEngine((args, call) => {
    if (args.includes("--all")) return call === 1 ? status : inventory(3, dead, { endpoint_kind: "tui" })
    if (args[1] === "status") return { exitCode: 3, stdout: JSON.stringify({ ...dead, socket: host.socket }) }
    if (args.includes("--socket")) {
      return { exitCode: 3, stdout: JSON.stringify({ action: "refuse", reason: "drain_unsupported" }) }
    }
    return { exitCode: 0, stdout: JSON.stringify({ action: "drained" }) }
  })
  const exitCode = await runDaemonCommand(["stop", "--drain", "--all", ...(wait ? ["--wait"] : [])], {
    engine,
    agentDir,
    pluginRoot,
    env: {},
    platform: "darwin",
    stdout,
    stderr,
    now: () => 0,
    pause: () => {
      throw new Error("fixture releases on the first poll")
    },
  })
  return { exitCode, output: stdout.text(), error: stderr.text(), calls: engine.calls.map((call) => call.args) }
}

describe("omo daemon stop --all --wait inventory", () => {
  for (const [reason, status] of [
    ["truncated inventory", { exitCode: 0, stdout: "{" }],
    ["unsupported inventory", { exitCode: 2 }],
    ["failed inventory with rows", inventory(1, host)],
    ["null row", inventory(0, host, null)],
    ["missing claims", inventory(0, host, { socket: "second.sock", reachable: true, generations: [] })],
    ["missing generations", inventory(0, { socket: host.socket, reachable: true, claims_live: 0 })],
    ["unreachable host with incomplete ownership", inventory(3, { ...dead, socket: host.socket, claims_live: -1 })],
    ["missing reachability", inventory(3, { ...dead, reachable: undefined })],
    ["missing socket", inventory(3, { ...dead, socket: undefined })],
    ["empty socket", inventory(0, { ...host, socket: "" })],
    ["invalid generation", inventory(3, { ...dead, generations: [null] })],
  ] as const) {
    test(`#given ${reason} #when stop waits #then refuse before sending any stop`, async () => {
      const result = await stopAll(status)
      expect(result.exitCode).toBe(3)
      expect(result.error).toContain("inventory")
      expect(result.calls).toHaveLength(1)
    })
  }

  for (const [reason, row] of [
    ["a live claim", { ...dead, claims_live: 1 }],
    ["a live generation", { ...dead, generations: [{ alive: true }] }],
    ["a reachable host", { ...dead, reachable: true }],
  ] as const) {
    test(`#given ${reason} without a socket #when stop waits #then refuse before stopping another host`, async () => {
      const result = await stopAll(inventory(0, host, row))
      expect(result.exitCode).toBe(3)
      expect(result.error).toContain("socket")
      expect(result.calls).toHaveLength(1)
    })
  }

  test("#given a dead socketless row and a terminal #when an unreachable host refuses #then wait only for that host", async () => {
    const result = await stopAll(inventory(3, dead, { endpoint_kind: "tui" }, { ...host, reachable: false }))
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain("rpc.sock: drained (1 polls)")
    expect(result.calls.filter((args) => args[1] === "stop")).toEqual([
      ["host", "stop", "--json", "--socket", host.socket, "--drain"],
    ])
  })

  test("#given no endpoints #when status exits three #then no stop is needed", async () => {
    const result = await stopAll(inventory(3))
    expect(result.exitCode).toBe(0)
    expect(result.calls).toHaveLength(1)
  })

  test("#given a pre-all engine #when not waiting #then preserve the single-daemon stop", async () => {
    const result = await stopAll({ exitCode: 2 }, false)
    expect(result.exitCode).toBe(0)
    expect(result.calls.at(-1)).toEqual(["host", "stop", "--json", "--drain"])
  })
})
