import { afterEach, describe, expect, test } from "bun:test"
import { rmSync } from "node:fs"
import { join } from "node:path"

import { runDaemonCommand } from "../bin/lib/daemon.js"
import { capture, endpoint, type EngineResult, scriptedEngine, workspace } from "./daemon-test-support"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixture() {
  const result = workspace()
  roots.push(result.root)
  return result
}

async function drainWithStatus(status: (elapsed: number) => EngineResult) {
  const { pluginRoot, agentDir } = fixture()
  const live = endpoint(join(agentDir, "rpc.sock"), { claimsLive: 1 })
  const stdout = capture()
  let clock = 0
  const engine = scriptedEngine((args, call) => {
    if (args.includes("--all")) return { exitCode: 0, stdout: JSON.stringify({ endpoints: call === 1 ? [live] : [] }) }
    if (args[1] === "stop") return { exitCode: 0, stdout: JSON.stringify({ action: "drained" }) }
    return status(clock)
  })
  const exitCode = await runDaemonCommand(["stop", "--drain", "--all", "--wait", "--timeout", "120"], {
    engine,
    agentDir,
    pluginRoot,
    env: {},
    platform: "darwin",
    stdout,
    stderr: capture(),
    now: () => clock,
    pause: (milliseconds: number) => {
      clock += milliseconds
    },
  })
  return { exitCode, elapsed: clock, output: stdout.text() }
}

describe("omo daemon drain wait ownership evidence", () => {
  test("#given a failed poll #when an unreachable host later confirms release #then wait retries before succeeding", async () => {
    const result = await drainWithStatus((elapsed) =>
      elapsed === 0
        ? { exitCode: 1 }
        : { exitCode: 3, stdout: JSON.stringify({ generations: [{ alive: false }], claims_live: 0 }) },
    )

    expect(result.exitCode).toBe(0)
    expect(result.output).toContain("drained (2 polls)")
  })

  for (const [reason, observation] of [
    ["truncated JSON", { exitCode: 3, stdout: "{" }],
    ["missing generations", { exitCode: 0, stdout: '{"claims_live":0}' }],
    ["missing claims", { exitCode: 3, stdout: '{"generations":[]}' }],
    ["invalid generations", { exitCode: 3, stdout: '{"generations":{},"claims_live":0}' }],
    ["null generation", { exitCode: 3, stdout: '{"generations":[null],"claims_live":0}' }],
    ["partial liveness", { exitCode: 3, stdout: '{"generations":[{"alive":false},{}],"claims_live":0}' }],
    ["non-boolean liveness", { exitCode: 3, stdout: '{"generations":[{"alive":0}],"claims_live":0}' }],
    ["invalid claims", { exitCode: 0, stdout: '{"generations":[],"claims_live":"0"}' }],
    ["failed command", { exitCode: 1, stdout: '{"generations":[],"claims_live":0}' }],
  ] as const) {
    test(`#given ${reason} #when every drain poll lacks evidence #then the deadline reports unknown status`, async () => {
      const result = await drainWithStatus(() => observation)

      expect(result.exitCode).toBe(3)
      expect(result.elapsed).toBeGreaterThanOrEqual(120_000)
      expect(result.output).toContain("TIMEOUT: status unknown")
    })
  }

  test("#given an endpoint with no live generation or claim #when drain is already unsupported #then it is already drained", async () => {
    const { pluginRoot, agentDir } = fixture()
    const drained = {
      ...endpoint(join(agentDir, "rpc", "shards", "p-aaaaaaaaaaaaaaaa.sock"), {
        shard: { kind: "p", key: "aaaaaaaaaaaaaaaa" },
        generations: [],
      }),
      generations: [],
    }
    const engine = scriptedEngine((args, call) =>
      args.includes("--all")
        ? { exitCode: 0, stdout: JSON.stringify({ endpoints: call === 1 ? [drained] : [] }) }
        : { exitCode: 3, stdout: JSON.stringify({ action: "refuse", reason: "drain_unsupported" }) },
    )
    const stdout = capture()

    const exitCode = await runDaemonCommand(["stop", "--drain", "--all", "--wait"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout,
      stderr: capture(),
      platform: "darwin",
      now: () => 0,
      pause: () => {
        throw new Error("already drained must not poll")
      },
    })

    expect(exitCode).toBe(0)
    expect(stdout.text()).toContain("already drained")
    expect(engine.calls.filter((call) => call.args[1] === "status" && call.args.includes("--socket"))).toHaveLength(0)
  })

  test("#given an already-draining live endpoint #when wait repeats stop #then the refusal becomes a wait-only continuation", async () => {
    const { pluginRoot, agentDir } = fixture()
    const live = {
      ...endpoint(join(agentDir, "rpc", "shards", "p-aaaaaaaaaaaaaaaa.sock"), {
        pid: 2,
        claimsLive: 1,
        shard: { kind: "p", key: "aaaaaaaaaaaaaaaa" },
      }),
      reachable: false,
    }
    let polls = 0
    const engine = scriptedEngine((args) => {
      if (args.includes("--all")) return { exitCode: 0, stdout: JSON.stringify({ endpoints: polls < 2 ? [live] : [] }) }
      if (args[1] === "stop") {
        return { exitCode: 3, stdout: JSON.stringify({ action: "refuse", reason: "drain_unsupported" }) }
      }
      polls += 1
      return polls === 1
        ? { exitCode: 3, stdout: JSON.stringify({ ...live, reachable: false }) }
        : {
            exitCode: 3,
            stdout: JSON.stringify({
              ...live,
              reachable: false,
              claims_live: 0,
              generations: live.generations.map((generation) => ({ ...generation, alive: false })),
            }),
          }
    })
    const stdout = capture()
    let clock = 0

    const exitCode = await runDaemonCommand(["stop", "--drain", "--all", "--wait", "--timeout", "2"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout,
      stderr: capture(),
      platform: "darwin",
      now: () => clock,
      pause: (milliseconds: number) => {
        clock += milliseconds
      },
    })

    expect(exitCode).toBe(0)
    expect(polls).toBe(2)
    expect(stdout.text()).toContain("drained (2 polls)")
  })

  test("#given a claims-only endpoint #when stop refuses #then wait continues until the claim is released", async () => {
    const { pluginRoot, agentDir } = fixture()
    const claimed = {
      ...endpoint(join(agentDir, "rpc", "shards", "p-aaaaaaaaaaaaaaaa.sock"), {
        claimsLive: 1,
        shard: { kind: "p", key: "aaaaaaaaaaaaaaaa" },
        generations: [],
      }),
      reachable: false,
      generations: [],
    }
    let polls = 0
    const engine = scriptedEngine((args) => {
      if (args.includes("--all"))
        return { exitCode: 3, stdout: JSON.stringify({ endpoints: polls < 2 ? [claimed] : [] }) }
      if (args[1] === "stop") {
        return { exitCode: 3, stdout: JSON.stringify({ action: "refuse", reason: "unknown_owner" }) }
      }
      polls += 1
      return {
        exitCode: 3,
        stdout: JSON.stringify({ ...claimed, claims_live: polls === 1 ? 1 : 0 }),
      }
    })
    const stdout = capture()
    let clock = 0

    const exitCode = await runDaemonCommand(["stop", "--drain", "--all", "--wait", "--timeout", "2"], {
      engine,
      pluginRoot,
      agentDir,
      env: {},
      stdout,
      stderr: capture(),
      platform: "darwin",
      now: () => clock,
      pause: (milliseconds: number) => {
        clock += milliseconds
      },
    })

    expect(exitCode).toBe(0)
    expect(polls).toBe(2)
    expect(stdout.text()).toContain("drained (2 polls)")
  })
})
