import { describe, expect, test } from "bun:test"
import { runDaemonCommand } from "../bin/lib/daemon.js"
import { capture, endpoint, type EngineResult, scriptedEngine } from "./daemon-test-support"

// Windows status returns logical socket paths; the engine derives the actual pipe.
const pipe = (key: string) => `C:\\isolated\\agent\\rpc\\omo-${key}.sock`
const one = pipe("one")
const two = pipe("two")
const current = { instanceId: "current", pid: 201, generation: 2, current: true, alive: true, sessions: 2 }
const old = { ...current, instanceId: "previous", pid: 200, generation: 1, current: false }
const host = {
  ...endpoint(one, { pid: 201, generation: 2, generations: [old, current] }),
  endpoint_kind: "rpc_host",
  instanceId: "current",
  processStartTime: "2026-12-30T10:00:00Z",
  sessions: { total: 2, worker: 1, retained: 1 },
}
const peer = { ...host, socket: two, reachable: false, reason: "live_unresponsive", generations: [current] }
const terminal = { ...host, socket: pipe("terminal"), endpoint_kind: "tui" }
const stale = { ...peer, socket: pipe("stale"), pid: null, reason: "dead", generations: [] }
const unknown = { ...peer, socket: pipe("unknown"), processStartTime: null }
const force = ["stop", "--all", "--force"]
const reply = (body: unknown, exitCode = 0) => ({ exitCode, stdout: JSON.stringify(body) })
const stopped = (rows: readonly (typeof current)[]) => ({ action: "stopped_all", stopped: rows, unproven: [] })
const socketOf = (args: readonly string[]) => args[args.indexOf("--socket") + 1]

async function run(
  argv: string[],
  rows: readonly unknown[],
  answer: (args: readonly string[]) => EngineResult = () => {
    throw new Error("unexpected engine command")
  },
  inventory = reply({ endpoints: rows }),
  platform: NodeJS.Platform = "win32",
) {
  const stdout = capture()
  const stderr = capture()
  let time = 0
  const engine = scriptedEngine((args, call) => (call === 1 ? inventory : answer(args)))
  const code = await runDaemonCommand(argv, {
    engine,
    platform,
    agentDir: "C:\\isolated\\agent",
    pluginRoot: "C:\\missing",
    env: {},
    stdout,
    stderr,
    now: () => time,
    pause: (ms: number) => {
      time += ms
    },
  })
  return { code, calls: engine.calls.map((c) => c.args), out: stdout.text(), err: stderr.text() }
}

for (const platform of ["win32", "linux", "darwin"] as const) {
  test(`#given ${platform} #when explicitly forcing #then report target and protected hosts`, async () => {
    const rows = [terminal, host, stale, unknown]
    const r = await run(
      [...force, "--json"],
      rows,
      (args) =>
        socketOf(args) === one
          ? reply(stopped([old, current]))
          : reply({ action: "refuse", reason: "unknown_owner" }, 3),
      undefined,
      platform,
    )
    expect(r.code).toBe(3)
    expect(r.calls.slice(1)).toEqual(
      [one, unknown.socket].map((socket) => ["host", "stop", "--json", "--socket", socket, "--all", "--force"]),
    )
    expect(JSON.parse(r.out).endpoints).toMatchObject([
      { socket: terminal.socket, state: "terminal" },
      { socket: one, state: "signalled", stopped: [old, current] },
      { socket: stale.socket, state: "stale" },
      { socket: unknown.socket, state: "refused", reason: "unknown_owner" },
    ])
    const drain = await run(
      ["stop", "--all", "--drain"],
      [host],
      () => reply({ action: "refuse", reason: "sessions_live" }, 3),
      undefined,
      platform,
    )
    expect(drain.code).toBe(platform === "win32" ? 2 : 3)
    expect(drain.calls.filter((args) => args[1] === "stop")).toHaveLength(platform === "win32" ? 0 : 1)
    expect(drain.calls.flat()).not.toContain("--force")
  })
}

describe("Windows daemon inventory and confirmed hard stop", () => {
  test("#given a disconnected app #when listing #then one read-only call separates stale state from live owners", async () => {
    const result = await run(["status", "--include-workers"], [host, peer, unknown, stale, terminal])
    expect(result.code).toBe(0)
    expect(result.calls).toEqual([["host", "status", "--json", "--all", "--include-workers"]])
    expect(result.out).toContain("1 worker")
    expect(result.out).toContain("1 retained")
    expect(result.out).toContain("pid 200")
    expect(result.out).toContain("pid 201")
    expect(result.out).toMatch(/omo-two.*unreachable/)
    expect(result.out).toMatch(/omo-unknown.*unproven.*start time/)
    expect(result.out).toMatch(/omo-stale.*stale/)
    expect(result.out).toContain("tui")
  })

  test("#given an unreachable owner #when listing JSON #then keep its evidence and engine exit code", async () => {
    const r = await run(["status", "--json"], [], undefined, reply({ endpoints: [unknown] }, 3))
    expect(r.code).toBe(3)
    expect(JSON.parse(r.out).endpoints[0]).toMatchObject({ ...unknown, ownership: "unproven" })
  })

  test("#given multiple pipes #when confirmed #then signal all generations but never a terminal or stale record", async () => {
    const r = await run(force, [host, terminal, stale, peer], (args) =>
      reply(stopped(socketOf(args) === one ? [old, current] : [current])),
    )
    expect(r.code).toBe(0)
    expect(r.calls.slice(1)).toEqual(
      [one, two].map((socket) => ["host", "stop", "--json", "--socket", socket, "--all", "--force"]),
    )
    expect(r.out).toContain("signalled")
    expect(r.out).not.toMatch(/drained|exited/)
    expect(r.err).toMatch(/other clients/i)
  })

  test("#given no start time #when confirmed #then delegate to the engine and keep its per-generation verdict", async () => {
    const r = await run([...force, "--json"], [unknown, host], (args) =>
      socketOf(args) === unknown.socket
        ? reply({ action: "stopped_all", stopped: [], unproven: [current], denied: [] })
        : reply(stopped([old, current])),
    )
    expect(r.code).toBe(3)
    expect(r.calls.slice(1).map(socketOf)).toEqual([unknown.socket, one])
    expect(JSON.parse(r.out).endpoints).toMatchObject([
      { socket: unknown.socket, state: "partial", unproven: [{ pid: 201 }] },
      { socket: one, state: "signalled" },
    ])
    expect(r.err).toMatch(/other clients/i)
  })

  test("#given a multi-generation endpoint without a start time #when forcing #then let the engine decide every generation", async () => {
    const history = { ...host, processStartTime: null, generations: [{ ...old, alive: false }, current] }
    const r = await run([...force, "--json"], [history], () => reply(stopped([current])))
    expect(r.code).toBe(0)
    expect(r.calls.slice(1).map(socketOf)).toEqual([one])
    expect(JSON.parse(r.out).endpoints).toMatchObject([{ socket: one, state: "signalled", stopped: [current] }])
  })

  test("#given an engine refusal and mixed generations #when stopping #then preserve every outcome even on exit zero", async () => {
    const facts = {
      detail: "The system denied the signal for this generation.",
      probe: "answered",
      registration: "start_missing",
      diagnosis: "No start time.",
      inventory: "omo host status --all",
    }
    const partial = {
      action: "stopped_all",
      stopped: [old],
      unproven: [current],
      denied: [{ instanceId: "d", pid: 203 }],
    }
    const r = await run([...force, "--json"], [peer, host], (args) =>
      socketOf(args) === two ? reply({ action: "refuse", reason: "unknown_owner", ...facts }, 3) : reply(partial),
    )
    expect(r.code).toBe(3)
    expect(JSON.parse(r.out).endpoints).toMatchObject([
      { socket: two, state: "refused", reason: "unknown_owner", ...facts },
      { socket: one, state: "partial", ...partial },
    ])
  })

  test("#given a refusal carrying a generation ledger #when waiting #then preserve the partial exit and refusal facts", async () => {
    const ledger = {
      action: "refuse",
      reason: "signal_denied",
      stopped: [old],
      denied: [current],
      unproven: [],
      probe: "answered",
      registration: "unknown",
      diagnosis: "Could not signal the current host.",
      inventory: "omo host status --all",
    }
    const r = await run([...force, "--wait", "--json"], [host], (args) =>
      args[1] === "stop" ? reply(ledger, 3) : reply({ ...host, generations: [current] }),
    )
    expect(r.code).toBe(3)
    expect(JSON.parse(r.out).endpoints[0]).toMatchObject({ ...ledger, state: "partial", exited: [old] })
  })

  test("#given a malformed deadline or a duplicated confirmation #then never ask a host to stop", async () => {
    for (const extra of [
      ["--timeout", "1"],
      ["--wait", "--timeout", "--json"],
      ["--force"],
      ["--wait", "--timeout", "1e8"],
    ]) {
      const r = await run([...force, ...extra], [])
      expect(r.code).toBe(2)
      expect(r.calls).toHaveLength(0)
    }
  })

  for (const reason of ["sessions_live", "unknown_owner"]) {
    test(`#given ${reason} without new fields #when not waiting #then never announce success`, async () => {
      const r = await run(force, [host], () => reply({ action: "refuse", reason }, 3))
      expect(r.code).toBe(3)
      expect(r.out).toContain(reason)
      expect(r.out).not.toMatch(/requested|signalled|drained/)
    })
  }

  test("#given a late exit #when waiting #then require the generations and all live claims to disappear", async () => {
    let polls = 0
    const r = await run([...force, "--wait", "--json"], [host], (args) => {
      if (args[1] === "stop") return reply(stopped([old, current]))
      if (args.includes("--all")) return reply({ endpoints: polls < 3 ? [host] : [] }, 3)
      polls++
      if (polls === 1) return reply({ ...host, reachable: false, generations: [old] }, 3)
      if (polls === 2) return reply({ ...host, reachable: false, generations: [], claims_live: 1 }, 3)
      return reply({ socket: one, reachable: false, generations: [], claims_live: 0 }, 3)
    })
    expect(r.code).toBe(0)
    expect(polls).toBe(3)
    expect(JSON.parse(r.out).endpoints[0].state).toBe("exited")
    expect(r.out).not.toContain("drained")
  })

  test("#given unknown status #when wait expires #then do not claim exit", async () => {
    const r = await run([...force, "--wait", "--timeout", "1"], [host], (args) =>
      args[1] === "stop" ? reply(stopped([old, current])) : reply({}, 3),
    )
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/timeout/i)
    expect(r.out).not.toMatch(/drained|exited/)
  })

  test("#given an empty stop response for a live record #when force returns zero #then fail closed", async () => {
    const r = await run(force, [host], () => reply(stopped([])))
    expect(r.code).toBe(3)
    expect(r.out).not.toContain("signalled")
  })

  test("#given incomplete discovery #when asked to stop #then do not fall back to a single endpoint", async () => {
    for (const inventory of [reply({}, 2), reply({ endpoints: [host, null] }), reply({ endpoints: [host] }, 1)]) {
      const r = await run(force, [], undefined, inventory)
      expect(r.code).toBe(3)
      expect(r.calls).toHaveLength(1)
    }
  })

  test("#given a signal-denied ledger with detail #when stopping #then keep the detail in JSON and the summary line", async () => {
    const detail = "The system denied the signal for this generation."
    const body = {
      action: "stopped_all",
      reason: "signal_denied",
      detail,
      stopped: [],
      unproven: [],
      denied: [current],
    }
    const json = await run([...force, "--json"], [host], () => reply(body, 3))
    expect(json.code).toBe(3)
    expect(JSON.parse(json.out).endpoints[0]).toMatchObject({
      socket: one,
      state: "partial",
      reason: "signal_denied",
      detail,
    })
    const text = await run(force, [host], () => reply(body, 3))
    expect(text.out).toContain("signal_denied")
    expect(text.out).toContain(detail)
  })

  test("#given a generation that exits before the stop #when waiting #then confirm exit even with an empty ledger", async () => {
    let polls = 0
    const r = await run([...force, "--wait", "--json"], [host], (args) => {
      if (args[1] === "stop") return reply(stopped([]))
      if (args.includes("--all")) return reply({ endpoints: polls === 1 ? [] : [host] }, 3)
      polls++
      return reply({ ...host, reachable: false, generations: [], claims_live: 0 }, 3)
    })
    expect(r.code).toBe(0)
    expect(polls).toBe(1)
    expect(JSON.parse(r.out).endpoints[0]).toMatchObject({ socket: one, state: "exited", exited: [] })
  })

  test("#given a ledger missing a generation that exited on its own #when waiting #then promote once status confirms exit", async () => {
    const r = await run([...force, "--wait", "--json"], [host], (args) =>
      args[1] === "stop"
        ? reply(stopped([old]))
        : args.includes("--all")
          ? reply({ endpoints: [] }, 3)
          : reply({ ...host, reachable: false, generations: [], claims_live: 0 }, 3),
    )
    expect(r.code).toBe(0)
    expect(JSON.parse(r.out).endpoints[0]).toMatchObject({ socket: one, state: "exited" })
  })

  test("#given an empty ledger while the host stays live #when waiting #then fail closed at the deadline", async () => {
    const r = await run([...force, "--wait", "--timeout", "1"], [host], (args) =>
      args[1] === "stop" ? reply(stopped([])) : reply(host),
    )
    expect(r.code).toBe(3)
    expect(r.out).toMatch(/timeout/i)
    expect(r.out).not.toMatch(/drained|exited|signalled/)
  })

  test("#given unsupported verbs or missing confirmation #then do not contact the engine", async () => {
    for (const argv of [["run"], ["adopt", "x"], ["handoff"], ["gc"], ["rollback-prepare"]]) {
      const r = await run(argv, [])
      expect(r.code).toBe(4)
      expect(r.calls).toHaveLength(0)
    }
    for (const argv of [
      ["stop", "--all"],
      ["stop", "--force"],
      [...force, "--drain"],
      [...force, "--typo"],
    ]) {
      const r = await run(argv, [])
      expect(r.code).toBe(2)
      expect(r.calls).toHaveLength(0)
    }
  })
})
