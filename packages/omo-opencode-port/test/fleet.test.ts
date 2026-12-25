// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import {
  createFleetExecutorFromRemoteExecPort,
  createFleetExecutorFromSpawnPort,
  createFleetFeature,
  createFleetPort,
  FLEET_TOOLS,
  normalizeFleetExecutorResult,
  normalizeFleetProbeVerdict,
  type FleetExecutorInput,
  type FleetExecutorPort,
  type FleetExecutorResult,
  type FleetFeatureDeps,
  type FleetProbeInput,
  type FleetProbePort,
} from "../src/features/fleet.ts"
import {
  netForwardsPath,
  recordNetForward,
  type RemoteExecPort,
  type RemoteExecRemoteConfig,
  type RemoteExecResult,
  type RemoteExecSpawnOptions,
  type RemoteExecSpawnPort,
} from "../src/features/remote-exec.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const HOST_SENTINEL = "host-sentinel-secret-value"

const REMOTES: RemoteExecRemoteConfig[] = [
  { name: "alpha", kind: "ssh", host: `user@alpha-${HOST_SENTINEL}.example` },
  { name: "beta", kind: "ssh", host: `user@beta-${HOST_SENTINEL}.example` },
  { name: "gamma", kind: "hc", host: `gamma-${HOST_SENTINEL}` },
  { name: "delta", kind: "ssh", host: `user@delta-${HOST_SENTINEL}.example` },
]

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

interface ExecCall {
  remote: string
  argv: string[]
  timeoutMs?: number
}

function makeExecutor(
  behavior: (input: FleetExecutorInput) => FleetExecutorResult | Promise<FleetExecutorResult> = () => ({
    ok: true,
    exitStatus: 0,
  }),
) {
  const calls: ExecCall[] = []
  const executorPort: FleetExecutorPort = async (input) => {
    calls.push({
      remote: input.remote,
      argv: [...input.argv],
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    })
    return behavior(input)
  }
  return { calls, executorPort }
}

function makeProbe(offline: ReadonlySet<string> = new Set()) {
  const calls: FleetProbeInput[] = []
  const probePort: FleetProbePort = (input) => {
    calls.push({ ...input })
    return offline.has(input.remote) ? "offline" : "online"
  }
  return { calls, probePort }
}

function makeFeatureContext(agentDir: string, config: Record<string, unknown> = {}): FeatureContext {
  return {
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config,
    client: {
      session: {
        prompt: async () => null,
        promptAsync: async () => null,
        messages: async () => null,
        abort: async () => null,
      },
    },
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir, dataDir: join(agentDir, "data"), projectDir: "/tmp" },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  }
}

function makeToolCtx(): ToolContext {
  return { sessionID: "ses-test", agent: "main", ask: async () => undefined, abort: () => {} }
}

async function initTools(deps: FleetFeatureDeps, agentDir: string, config: Record<string, unknown> = {}) {
  const feature = createFleetFeature(deps)
  const ctx = makeFeatureContext(agentDir, config)
  const registration = await feature.init(ctx)
  return {
    feature,
    ctx,
    tools: registration.tools as Record<string, V1ToolDefinition>,
  }
}

function opCalls(calls: readonly ExecCall[]): ExecCall[] {
  return calls.filter((call) => !(call.argv.length === 1 && call.argv[0] === "true"))
}

describe("fleet feature registration", () => {
  test("#given the factory #when inspected #then name, soft remote-exec requirement and three tool claims are correct", () => {
    const feature = createFleetFeature()
    expect(feature.name).toBe("fleet")
    expect(feature.apiVersion).toBe(1)
    expect(feature.provides).toEqual(["fleet"])
    expect(feature.requires).toEqual(["remote-exec"])
    expect(feature.claims?.tools).toEqual(["fleet_list", "fleet_fanout", "fleet_stats"])
    expect(FLEET_TOOLS).toEqual(["fleet_list", "fleet_fanout", "fleet_stats"])
  })

  test("#given probe and executor result values #when normalized #then verdicts and timeout flags are classified exactly", () => {
    expect(normalizeFleetProbeVerdict(true)).toBe("online")
    expect(normalizeFleetProbeVerdict(false)).toBe("offline")
    expect(normalizeFleetProbeVerdict("online")).toBe("online")
    expect(normalizeFleetProbeVerdict(" Offline ")).toBe("offline")
    expect(normalizeFleetProbeVerdict("unavailable")).toBe("unavailable")
    expect(normalizeFleetProbeVerdict({ online: true })).toBe("online")
    expect(normalizeFleetProbeVerdict({ online: false })).toBe("offline")
    expect(normalizeFleetProbeVerdict({ probe: "offline" })).toBe("offline")
    expect(normalizeFleetProbeVerdict({ ok: true })).toBe("online")
    expect(normalizeFleetProbeVerdict(undefined)).toBe("unavailable")
    expect(normalizeFleetProbeVerdict("sideways")).toBe("unavailable")

    expect(normalizeFleetExecutorResult({ ok: true, exitStatus: 0 })).toMatchObject({ ok: true, exitStatus: 0 })
    expect(normalizeFleetExecutorResult({ status: 0, stdout: "hi" })).toMatchObject({ ok: true, exitStatus: 0 })
    expect(normalizeFleetExecutorResult({ status: 3, stderr: "boom" })).toMatchObject({ ok: false, exitStatus: 3 })
    expect(normalizeFleetExecutorResult({ ok: false, error: "command timed out" })).toMatchObject({
      ok: false,
      timedOut: true,
    })
    expect(normalizeFleetExecutorResult({ ok: false, code: "timeout" })).toMatchObject({
      ok: false,
      timedOut: true,
    })
  })
})

describe("fleet_fanout classification (K6)", () => {
  test("#given a mixed roster with one offline remote #when fanout runs targets with a duplicate #then tallies are exact and the duplicate never executes", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const { calls, executorPort } = makeExecutor((input) =>
      input.remote === "beta"
        ? { ok: false, code: "remote_exit", error: "beta exploded", exitStatus: 3 }
        : { ok: true, exitStatus: 0 },
    )
    const { calls: probeCalls, probePort } = makeProbe(new Set(["gamma"]))
    const { tools } = await initTools({ remotes: REMOTES, executorPort, probePort }, agentDir)

    const result = await tools["fleet_fanout"]!.execute(
      {
        targets: ["alpha", "beta", "gamma", "delta", "alpha"],
        op: { argv: ["deploy", "--check"] },
        timeoutMs: 1234,
      },
      makeToolCtx(),
    )

    expect(result).toMatchObject({
      ok: true,
      cancelled: false,
      total: 5,
      tallies: { fulfilled: 2, rejected: 1, skipped: 2 },
      configuredRemotes: ["alpha", "beta", "gamma", "delta"],
    })
    expect((result as { outcomes: unknown }).outcomes).toEqual([
      { remote: "alpha", status: "fulfilled", exitStatus: 0 },
      { remote: "beta", status: "rejected", reason: "beta exploded", code: "remote_exit", exitStatus: 3 },
      { remote: "gamma", status: "skipped", reason: "offline" },
      { remote: "delta", status: "fulfilled", exitStatus: 0 },
      { remote: "alpha", status: "skipped", reason: "duplicate" },
    ])
    expect(calls).toEqual([
      { remote: "alpha", argv: ["deploy", "--check"], timeoutMs: 1234 },
      { remote: "beta", argv: ["deploy", "--check"], timeoutMs: 1234 },
      { remote: "delta", argv: ["deploy", "--check"], timeoutMs: 1234 },
    ])
    expect(probeCalls.map((call) => call.remote)).toEqual(["alpha", "beta", "gamma", "delta"])
    expect(JSON.stringify(result)).not.toContain(HOST_SENTINEL)
  })

  test("#given the same target three times #when fanout runs #then the executor sees that target exactly once", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const { calls, executorPort } = makeExecutor()
    const { probePort } = makeProbe()
    const { tools } = await initTools({ remotes: REMOTES, executorPort, probePort }, agentDir)

    const result = await tools["fleet_fanout"]!.execute(
      { targets: ["alpha", "alpha", "alpha"], op: { argv: ["echo", "hi"] } },
      makeToolCtx(),
    )

    expect(result).toMatchObject({ tallies: { fulfilled: 1, rejected: 0, skipped: 2 }, total: 3 })
    expect(calls.filter((call) => call.remote === "alpha")).toHaveLength(1)
    expect(opCalls(calls)).toHaveLength(1)
  })

  test("#given an unknown target #when fanout runs #then it rejects naming the configured roster and never probes or executes", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const { calls, executorPort } = makeExecutor()
    const { calls: probeCalls, probePort } = makeProbe()
    const { tools } = await initTools(
      { remotes: REMOTES.slice(0, 2), executorPort, probePort },
      agentDir,
    )

    const result = await tools["fleet_fanout"]!.execute(
      { targets: ["ghost"], op: { argv: ["echo", "hi"] } },
      makeToolCtx(),
    )

    expect(result).toMatchObject({
      ok: true,
      cancelled: false,
      tallies: { fulfilled: 0, rejected: 1, skipped: 0 },
      configuredRemotes: ["alpha", "beta"],
    })
    const outcomes = (result as { outcomes: Array<{ reason?: string; code?: string }> }).outcomes
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject({ remote: "ghost", status: "rejected", code: "unknown_remote" })
    expect(outcomes[0]!.reason).toContain("ghost")
    expect(outcomes[0]!.reason).toContain("alpha")
    expect(outcomes[0]!.reason).toContain("beta")
    expect(calls).toEqual([])
    expect(probeCalls).toEqual([])
  })

  test("#given op argv plus extra args tokens #when fanout runs #then args append after op argv for every target", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const { calls, executorPort } = makeExecutor()
    const { probePort } = makeProbe()
    const { tools } = await initTools({ remotes: REMOTES, executorPort, probePort }, agentDir)

    const result = await tools["fleet_fanout"]!.execute(
      { targets: ["alpha", "beta"], op: { argv: ["deploy"] }, args: ["--check", "prod"] },
      makeToolCtx(),
    )

    expect(result).toMatchObject({ tallies: { fulfilled: 2, rejected: 0, skipped: 0 } })
    expect(calls.map((call) => call.argv)).toEqual([
      ["deploy", "--check", "prod"],
      ["deploy", "--check", "prod"],
    ])
  })

  test("#given an executor timeout #when fanout runs #then the target rejects with reason timeout", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const { executorPort } = makeExecutor(() => ({ ok: false, error: "ETIMEDOUT: timed out after budget" }))
    const { probePort } = makeProbe()
    const { tools } = await initTools({ remotes: REMOTES, executorPort, probePort }, agentDir)

    const result = await tools["fleet_fanout"]!.execute(
      { targets: ["alpha"], op: { argv: ["slow", "cmd"] }, timeoutMs: 50 },
      makeToolCtx(),
    )

    expect(result).toMatchObject({ tallies: { fulfilled: 0, rejected: 1, skipped: 0 } })
    expect((result as { outcomes: unknown }).outcomes).toEqual([
      { remote: "alpha", status: "rejected", reason: "timeout", code: "timeout" },
    ])
  })

  test("#given shell-string op shapes #when fanout runs #then each refuses wholesale and the executor is never called", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const { calls, executorPort } = makeExecutor()
    const { probePort } = makeProbe()
    const { tools } = await initTools({ remotes: REMOTES, executorPort, probePort }, agentDir)

    const stringOp = await tools["fleet_fanout"]!.execute(
      { targets: ["alpha"], op: "echo hi" },
      makeToolCtx(),
    )
    expect(stringOp).toMatchObject({ ok: false, code: "shell_string_refused", outcomes: [], total: 0 })

    const stringArgv = await tools["fleet_fanout"]!.execute(
      { targets: ["alpha"], op: { argv: "echo hi" } },
      makeToolCtx(),
    )
    expect(stringArgv).toMatchObject({ ok: false, code: "shell_string_refused", outcomes: [] })

    const dashArgv0 = await tools["fleet_fanout"]!.execute(
      { targets: ["alpha"], op: { argv: ["-rf", "/"] } },
      makeToolCtx(),
    )
    expect(dashArgv0).toMatchObject({ ok: false, code: "invalid_argv", outcomes: [] })
    expect(calls).toEqual([])
  })

  test("#given an already-aborted signal #when fanout runs #then every target is skipped-cancelled and nothing probes or executes", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const { calls, executorPort } = makeExecutor()
    const { calls: probeCalls, probePort } = makeProbe()
    const { tools } = await initTools({ remotes: REMOTES, executorPort, probePort }, agentDir)
    const signal = { aborted: true }

    const result = await tools["fleet_fanout"]!.execute(
      { targets: ["alpha", "beta"], op: { argv: ["echo", "hi"] }, signal },
      makeToolCtx(),
    )

    expect(result).toMatchObject({
      ok: false,
      cancelled: true,
      tallies: { fulfilled: 0, rejected: 0, skipped: 2 },
    })
    expect((result as { outcomes: unknown }).outcomes).toEqual([
      { remote: "alpha", status: "skipped", reason: "cancelled" },
      { remote: "beta", status: "skipped", reason: "cancelled" },
    ])
    expect(calls).toEqual([])
    expect(probeCalls).toEqual([])
    expect(JSON.stringify(result)).not.toContain("partial")
  })
})

describe("fleet_fanout cancellation", () => {
  test("#given a signal that flips while the first target runs #when fanout continues #then it reports cancelled with remaining skipped-cancelled and correct fulfilled count", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const signal = { aborted: false }
    const gate = deferred<FleetExecutorResult>()
    const firstCallSeen = deferred<void>()
    const { calls, executorPort } = makeExecutor((input) => {
      if (input.remote === "alpha") {
        firstCallSeen.resolve(undefined)
        return gate.promise
      }
      return { ok: true, exitStatus: 0 }
    })
    const { probePort } = makeProbe()
    const { tools } = await initTools({ remotes: REMOTES, executorPort, probePort }, agentDir)

    const fanoutPromise = tools["fleet_fanout"]!.execute(
      { targets: ["alpha", "beta", "gamma"], op: { argv: ["deploy"] }, signal },
      makeToolCtx(),
    )
    await firstCallSeen.promise
    signal.aborted = true
    gate.resolve({ ok: true, exitStatus: 0 })
    const result = await fanoutPromise

    expect(result).toMatchObject({
      ok: false,
      cancelled: true,
      tallies: { fulfilled: 1, rejected: 0, skipped: 2 },
      total: 3,
    })
    expect((result as { outcomes: unknown }).outcomes).toEqual([
      { remote: "alpha", status: "fulfilled", exitStatus: 0 },
      { remote: "beta", status: "skipped", reason: "cancelled" },
      { remote: "gamma", status: "skipped", reason: "cancelled" },
    ])
    expect(calls.map((call) => call.remote)).toEqual(["alpha"])
    expect(JSON.stringify(result)).not.toContain("partial")
    expect(JSON.stringify(result)).not.toContain("success")
  })
})

describe("fleet_list", () => {
  test("#given configured remotes with host sentinels #when fleet_list runs #then names and kinds only appear with probe verdicts", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const { executorPort } = makeExecutor()
    const { probePort } = makeProbe(new Set(["beta"]))
    const { tools } = await initTools({ remotes: REMOTES, executorPort, probePort }, agentDir)

    const result = await tools["fleet_list"]!.execute({}, makeToolCtx())

    expect(result).toEqual({
      remotes: [
        { name: "alpha", kind: "ssh", probe: "online" },
        { name: "beta", kind: "ssh", probe: "offline" },
        { name: "gamma", kind: "hc", probe: "online" },
        { name: "delta", kind: "ssh", probe: "online" },
      ],
      configuredRemotes: ["alpha", "beta", "gamma", "delta"],
      remoteExecAvailable: true,
    })
    expect(JSON.stringify(result)).not.toContain(HOST_SENTINEL)
    expect(JSON.stringify(result)).not.toContain("alpha-")
  })

  test("#given no remote-exec service and no injected ports #when fleet_list runs #then remotes list with probe unavailable and it never throws", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const { tools } = await initTools({ remotes: REMOTES.slice(0, 2) }, agentDir)

    const result = await tools["fleet_list"]!.execute({}, makeToolCtx())

    expect(result).toEqual({
      remotes: [
        { name: "alpha", kind: "ssh", probe: "unavailable" },
        { name: "beta", kind: "ssh", probe: "unavailable" },
      ],
      configuredRemotes: ["alpha", "beta"],
      remoteExecAvailable: false,
    })
  })
})

describe("fleet service soft-probe and deps precedence", () => {
  test("#given a remote-exec service registered after init #when fanout runs #then the service executor is used with a default true probe", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const execCalls: Array<{ remote?: unknown; argv?: unknown }> = []
    const fakeService: RemoteExecPort = {
      configuredRemoteNames: () => ["alpha", "beta"],
      listRemotes: () => ["alpha", "beta"],
      exec: async (input) => {
        execCalls.push({ remote: input.remote, argv: input.argv })
        return { ok: true, exitStatus: 0, stdout: "", stderr: "" } satisfies RemoteExecResult
      },
      readFile: async () => ({ ok: false }),
      writeFile: async () => ({ ok: false }),
      editFile: async () => ({ ok: false }),
      listFiles: async () => ({ ok: false }),
      parseRef: () => ({ ok: false }),
      fetchFile: async () => ({ ok: false }),
      forward: async () => ({ ok: false }),
      connect: async () => ({ ok: false }),
      close: async () => ({ ok: false }),
    }
    const { ctx, tools } = await initTools({}, agentDir)
    ctx.services.set("remote-exec", fakeService)

    const listed = await tools["fleet_list"]!.execute({}, makeToolCtx())
    expect(listed).toEqual({
      remotes: [
        { name: "alpha", kind: "unknown", probe: "online" },
        { name: "beta", kind: "unknown", probe: "online" },
      ],
      configuredRemotes: ["alpha", "beta"],
      remoteExecAvailable: true,
    })

    execCalls.length = 0
    const result = await tools["fleet_fanout"]!.execute(
      { targets: ["alpha"], op: { argv: ["deploy", "--check"] } },
      makeToolCtx(),
    )
    expect(result).toMatchObject({ tallies: { fulfilled: 1, rejected: 0, skipped: 0 } })
    expect(execCalls).toEqual([
      { remote: "alpha", argv: ["true"] },
      { remote: "alpha", argv: ["deploy", "--check"] },
    ])
  })

  test("#given an injected executorPort and a broken service #when fanout runs #then deps win and the service is never executed through", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const { calls, executorPort } = makeExecutor()
    const { probePort } = makeProbe()
    const { ctx, tools } = await initTools({ remotes: REMOTES, executorPort, probePort }, agentDir)
    let serviceExecCalls = 0
    ctx.services.set("remote-exec", {
      exec: async () => {
        serviceExecCalls += 1
        return { ok: false, error: "service must not be used" }
      },
    })

    const result = await tools["fleet_fanout"]!.execute(
      { targets: ["alpha"], op: { argv: ["echo", "hi"] } },
      makeToolCtx(),
    )

    expect(result).toMatchObject({ tallies: { fulfilled: 1, rejected: 0, skipped: 0 } })
    expect(calls).toHaveLength(1)
    expect(serviceExecCalls).toBe(0)
  })

  test("#given a remote-exec port adapter #when executed #then exec receives remote name plus argv and results normalize", async () => {
    const seen: Array<{ remote?: unknown; argv?: unknown }> = []
    const adapter = createFleetExecutorFromRemoteExecPort({
      exec: async (input: { remote?: unknown; argv?: unknown }): Promise<RemoteExecResult> => {
        seen.push({ remote: input.remote, argv: input.argv })
        return { ok: true, exitStatus: 0, stdout: "done", stderr: "" }
      },
    })

    const result = await adapter({ remote: "alpha", argv: ["echo", "hi"], timeoutMs: 999 })

    expect(result).toMatchObject({ ok: true, exitStatus: 0, stdout: "done" })
    expect(seen).toEqual([{ remote: "alpha", argv: ["echo", "hi"] }])
  })

  test("#given a spawn port adapter #when executed #then ssh and hc argv shapes are built with shell false and timeout forwarded", async () => {
    interface SpawnCall {
      binary: string
      args: string[]
      options?: RemoteExecSpawnOptions
    }
    const calls: SpawnCall[] = []
    const spawn: RemoteExecSpawnPort = (binary, args, options) => {
      calls.push({ binary, args: [...args], options })
      return { status: 0, stdout: "ok", stderr: "" }
    }
    const executor = createFleetExecutorFromSpawnPort(spawn, [
      { name: "alpha", kind: "ssh", host: "user@alpha.example" },
      { name: "term", kind: "hc", host: "tb1", binary: "/opt/hc" },
    ])

    const sshResult = await executor({ remote: "alpha", argv: ["echo", "hi"], timeoutMs: 99 })
    const hcResult = await executor({ remote: "term", argv: ["echo", "hi"] })

    expect(sshResult).toMatchObject({ ok: true, exitStatus: 0 })
    expect(hcResult).toMatchObject({ ok: true, exitStatus: 0 })
    expect(calls[0]).toEqual({
      binary: "ssh",
      args: ["user@alpha.example", "--", "echo", "hi"],
      options: { shell: false, timeoutMs: 99 },
    })
    expect(calls[1]!.binary).toBe("/opt/hc")
    expect(calls[1]!.args).toEqual(["exec", "tb1", "--", "echo", "hi"])
    expect(calls[1]!.options?.shell).toBe(false)
  })
})

describe("fleet_stats", () => {
  test("#given a fresh feature #when fleet_stats runs #then shapes are zeroed, lastFanout is null, and forwards are null without a service", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const { tools } = await initTools({ remotes: REMOTES.slice(0, 2) }, agentDir)

    const result = await tools["fleet_stats"]!.execute({}, makeToolCtx())

    expect(result).toEqual({
      remotes: [
        {
          name: "alpha",
          kind: "ssh",
          probe: "unavailable",
          fanout: { fulfilled: 0, rejected: 0, skipped: 0 },
          lastFanout: null,
          forwards: null,
        },
        {
          name: "beta",
          kind: "ssh",
          probe: "unavailable",
          fanout: { fulfilled: 0, rejected: 0, skipped: 0 },
          lastFanout: null,
          forwards: null,
        },
      ],
      configuredRemotes: ["alpha", "beta"],
      remoteExecAvailable: false,
      probeAvailable: false,
      lastFanout: null,
      ephemeral: true,
    })
    expect(JSON.stringify(result)).not.toContain(HOST_SENTINEL)
  })

  test("#given a completed fanout and a forward ledger #when fleet_stats runs #then tallies and forward counts are exact per remote", async () => {
    const agentDir = makeTempDir("omo-fleet-")
    const dataDir = join(agentDir, "data")
    const ledgerPath = netForwardsPath(dataDir)
    recordNetForward(ledgerPath, { remote: "alpha", localPort: 10001, remotePort: 20001 })
    recordNetForward(ledgerPath, { remote: "alpha", localPort: 10002, remotePort: 20002 })
    recordNetForward(ledgerPath, { remote: "beta", localPort: 10003, remotePort: 20003 })
    const { executorPort } = makeExecutor((input) =>
      input.remote === "beta" ? { ok: false, error: "beta down" } : { ok: true, exitStatus: 0 },
    )
    const { probePort } = makeProbe(new Set(["gamma"]))
    const { tools } = await initTools(
      { remotes: REMOTES, executorPort, probePort, forwardsPath: ledgerPath },
      agentDir,
    )

    await tools["fleet_fanout"]!.execute(
      { targets: ["alpha", "beta", "gamma", "alpha"], op: { argv: ["deploy"] } },
      makeToolCtx(),
    )
    const result = await tools["fleet_stats"]!.execute({}, makeToolCtx())

    expect(result).toMatchObject({
      configuredRemotes: ["alpha", "beta", "gamma", "delta"],
      remoteExecAvailable: true,
      probeAvailable: true,
      ephemeral: true,
      lastFanout: { tallies: { fulfilled: 1, rejected: 1, skipped: 2 }, total: 4, cancelled: false },
    })
    const remotes = (result as { remotes: Array<Record<string, unknown>> }).remotes
    expect(remotes).toEqual([
      {
        name: "alpha",
        kind: "ssh",
        probe: "online",
        fanout: { fulfilled: 1, rejected: 0, skipped: 1 },
        lastFanout: { fulfilled: 1, rejected: 0, skipped: 1 },
        forwards: 2,
      },
      {
        name: "beta",
        kind: "ssh",
        probe: "online",
        fanout: { fulfilled: 0, rejected: 1, skipped: 0 },
        lastFanout: { fulfilled: 0, rejected: 1, skipped: 0 },
        forwards: 1,
      },
      {
        name: "gamma",
        kind: "hc",
        probe: "offline",
        fanout: { fulfilled: 0, rejected: 0, skipped: 1 },
        lastFanout: { fulfilled: 0, rejected: 0, skipped: 1 },
        forwards: 0,
      },
      {
        name: "delta",
        kind: "ssh",
        probe: "online",
        fanout: { fulfilled: 0, rejected: 0, skipped: 0 },
        lastFanout: null,
        forwards: 0,
      },
    ])
    expect(JSON.stringify(result)).not.toContain(HOST_SENTINEL)
  })

  test("#given a standalone fleet port #when fanout then stats run #then counters are stored on the port instance", async () => {
    const { executorPort } = makeExecutor()
    const { probePort } = makeProbe()
    const port = createFleetPort({ remotes: REMOTES.slice(0, 1), executorPort, probePort })

    const fanout = await port.fanout({ targets: ["alpha"], op: { argv: ["echo", "hi"] } })
    const stats = await port.stats()

    expect(fanout.tallies).toEqual({ fulfilled: 1, rejected: 0, skipped: 0 })
    expect(stats.remotes[0]).toMatchObject({
      name: "alpha",
      fanout: { fulfilled: 1, rejected: 0, skipped: 0 },
      lastFanout: { fulfilled: 1, rejected: 0, skipped: 0 },
    })
    expect(stats.ephemeral).toBe(true)
  })
})
