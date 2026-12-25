// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import {
  buildMagicPacket,
  COLD_WAKE_CONFIRMATION_ERROR,
  COLD_WAKE_TOOLS,
  createColdWakeFeature,
  createColdWakePort,
  DEFAULT_COLD_WAKE_UNIT,
  type ColdWakePort,
  type ColdWakeResult,
  type ColdWakeRunResult,
  type ColdWakeStatus,
  type ColdWakeTarget,
  type ColdWakeWolSend,
} from "../src/features/cold-wake.ts"
import type { V1ToolDefinition } from "../src/kernel/host-types.ts"

interface RunnerCall { command: string; args: string[] }

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function writeRegistry(agentDir: string, devices: unknown): void {
  writeFileSync(join(agentDir, "devices.json"), JSON.stringify(devices), "utf8")
}

function makeRunner(result: ColdWakeRunResult = { status: 0, stdout: "" }) {
  const calls: RunnerCall[] = []
  const runner = (command: string, args: readonly string[]): ColdWakeRunResult => {
    calls.push({ command, args: [...args] })
    return result
  }
  return { calls, runner }
}

function makeWolSend() {
  const calls: Array<{ packet: Uint8Array; address: string; port: number }> = []
  const wolSend: ColdWakeWolSend = (packet, address, port) => {
    calls.push({ packet: new Uint8Array(packet), address, port })
  }
  return { calls, wolSend }
}

function makeFeatureContext(agentDir: string): FeatureContext {
  return {
    log: () => {}, location: { directory: "/tmp", worktree: "/tmp" }, options: {}, config: {},
    client: { session: { prompt: async () => null, promptAsync: async () => null, messages: async () => null, abort: async () => null } },
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir, dataDir: join(agentDir, "data"), projectDir: "/tmp" },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map<string, unknown>(), deferStartupWork: () => {},
  }
}

function makeToolCtx(): ToolContext {
  return { sessionID: "ses-test", agent: "main", ask: async () => undefined, abort: () => {} }
}

describe("cold-wake feature registration", () => {
  test("#given the factory #when inspected #then it provides cold-wake, requires device-bootstrap, claims both tools", () => {
    const feature = createColdWakeFeature()
    expect(feature.name).toBe("cold-wake")
    expect(feature.apiVersion).toBe(1)
    expect(feature.provides).toEqual(["cold-wake"])
    expect(feature.requires).toEqual(["device-bootstrap"])
    expect(feature.claims?.tools).toEqual(["cold_wake_status", "cold_wake"])
    expect(COLD_WAKE_TOOLS).toEqual(["cold_wake_status", "cold_wake"])
  })
})

describe("cold-wake port wake paths", () => {
  test("#given a confirmed systemd target #when wake runs #then it starts the default unit via systemctl --user", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner()
    const port = createColdWakePort({ runner, agentDir })
    const result: ColdWakeResult = await port.wake({ via: "systemd", __userConfirmed: true })
    expect(result.ok).toBe(true)
    expect(result.via).toBe("systemd")
    expect(result.unit).toBe(DEFAULT_COLD_WAKE_UNIT)
    expect(calls).toEqual([{ command: "systemctl", args: ["--user", "start", DEFAULT_COLD_WAKE_UNIT] }])
  })

  test("#given a confirmed empty target #when wake runs #then it wakes this device locally via systemd", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner()
    const port = createColdWakePort({ runner, agentDir })
    const result = await port.wake({ __userConfirmed: true })
    expect(result.ok).toBe(true)
    expect(result.via).toBe("systemd")
    expect(calls).toEqual([{ command: "systemctl", args: ["--user", "start", DEFAULT_COLD_WAKE_UNIT] }])
  })

  test("#given a caller-supplied unit #when wake runs #then systemctl receives that unit", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner()
    const port = createColdWakePort({ runner, agentDir })
    const result = await port.wake({ via: "systemd", unit: "custom-host.service", __userConfirmed: true })
    expect(result.ok).toBe(true)
    expect(calls).toEqual([{ command: "systemctl", args: ["--user", "start", "custom-host.service"] }])
  })

  test("#given a confirmed host with no via #when wake runs #then it ssh-es BatchMode systemctl start", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner()
    const port = createColdWakePort({ runner, agentDir })
    const result = await port.wake({ host: "nas.local", __userConfirmed: true })
    expect(result.ok).toBe(true)
    expect(result.via).toBe("ssh")
    expect(result.host).toBe("nas.local")
    expect(calls).toEqual([{ command: "ssh", args: ["-o", "BatchMode=yes", "nas.local", "systemctl", "--user", "start", DEFAULT_COLD_WAKE_UNIT] }])
  })

  test("#given a confirmed mac with no via #when wake runs #then it sends a magic packet via the injected dgram send and never runs a command", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner()
    const { calls: wolCalls, wolSend } = makeWolSend()
    const port = createColdWakePort({ runner, wolSend, agentDir })
    const result = await port.wake({ mac: "AA:BB:CC:DD:EE:FF", __userConfirmed: true })
    expect(result.ok).toBe(true)
    expect(result.via).toBe("wol")
    expect(result.mac).toBe("AA:BB:CC:DD:EE:FF")
    expect(calls).toEqual([])
    expect(wolCalls).toHaveLength(1)
    const sent = wolCalls[0]!
    expect(sent.address).toBe("255.255.255.255")
    expect(sent.port).toBe(9)
    expect(sent.packet).toHaveLength(102)
    expect([...sent.packet.slice(0, 6)]).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    expect([...sent.packet.slice(6, 12)]).toEqual([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff])
    expect([...sent.packet.slice(96, 102)]).toEqual([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff])
  })

  test("#given buildMagicPacket #when called with a mac #then it builds header plus 16 repetitions, and rejects bad macs", () => {
    const packet = buildMagicPacket("aa-bb-cc-dd-ee-ff")
    expect(packet).toHaveLength(102)
    expect([...packet.slice(0, 6)]).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    expect([...packet.slice(12, 18)]).toEqual([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff])
    expect(() => buildMagicPacket("not-a-mac")).toThrow("invalid mac address: not-a-mac")
  })
})

describe("cold-wake confirmation gate", () => {
  test("#given no confirmation #when wake runs #then it refuses with the pinned error and never calls the runner or wol send", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner()
    const { calls: wolCalls, wolSend } = makeWolSend()
    const port = createColdWakePort({ runner, wolSend, agentDir })
    const targets: ColdWakeTarget[] = [
      { via: "systemd" },
      { host: "nas.local" },
      { mac: "AA:BB:CC:DD:EE:FF", __userConfirmed: false },
      {},
    ]
    for (const target of targets) {
      const result = await port.wake(target)
      expect(result).toEqual({ ok: false, error: COLD_WAKE_CONFIRMATION_ERROR })
      expect(result.error).toBe("cold wake requires user confirmation")
    }
    expect(calls).toEqual([])
    expect(wolCalls).toEqual([])
  })
})

describe("cold-wake device registry", () => {
  test("#given a registry with an enrolled device #when wake uses its deviceID #then the enrolled host is ssh-ed", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    writeRegistry(agentDir, [{ deviceID: "dev-1", host: "nas.local" }])
    const { calls, runner } = makeRunner()
    const port = createColdWakePort({ runner, agentDir })
    const result = await port.wake({ deviceID: "dev-1", __userConfirmed: true })
    expect(result.ok).toBe(true)
    expect(result.deviceID).toBe("dev-1")
    expect(result.host).toBe("nas.local")
    expect(calls).toEqual([{ command: "ssh", args: ["-o", "BatchMode=yes", "nas.local", "systemctl", "--user", "start", DEFAULT_COLD_WAKE_UNIT] }])
  })

  test("#given a registry entry with only a mac #when wake uses its deviceID #then a magic packet goes to that mac", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    writeRegistry(agentDir, { devices: [{ deviceID: "dev-2", mac: "11:22:33:44:55:66" }] })
    const { calls, runner } = makeRunner()
    const { calls: wolCalls, wolSend } = makeWolSend()
    const port = createColdWakePort({ runner, wolSend, agentDir })
    const result = await port.wake({ deviceID: "dev-2", __userConfirmed: true })
    expect(result.ok).toBe(true)
    expect(result.via).toBe("wol")
    expect(calls).toEqual([])
    expect(wolCalls).toHaveLength(1)
    expect([...wolCalls[0]!.packet.slice(6, 12)]).toEqual([0x11, 0x22, 0x33, 0x44, 0x55, 0x66])
  })

  test("#given a registry entry unit #when wake resolves that device #then the enrolled unit wins over a caller unit", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    writeRegistry(agentDir, [{ deviceID: "dev-3", unit: "enrolled.service" }])
    const { calls, runner } = makeRunner()
    const port = createColdWakePort({ runner, agentDir })
    const result = await port.wake({ deviceID: "dev-3", via: "systemd", unit: "caller.service", __userConfirmed: true })
    expect(result.ok).toBe(true)
    expect(calls).toEqual([{ command: "systemctl", args: ["--user", "start", "enrolled.service"] }])
  })

  test("#given a registry #when wake names an unknown deviceID #then it honestly refuses and runs nothing", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    writeRegistry(agentDir, [{ deviceID: "dev-1", host: "nas.local" }])
    const { calls, runner } = makeRunner()
    const { calls: wolCalls, wolSend } = makeWolSend()
    const port = createColdWakePort({ runner, wolSend, agentDir })
    const byID = await port.wake({ deviceID: "dev-nope", __userConfirmed: true })
    expect(byID.ok).toBe(false)
    expect(byID.error).toContain("unknown device")
    expect(byID.error).toContain("dev-nope")
    const byHost = await port.wake({ host: "evil.local", __userConfirmed: true })
    expect(byHost.ok).toBe(false)
    expect(byHost.error).toContain("unknown device")
    expect(calls).toEqual([])
    expect(wolCalls).toEqual([])
  })

  test("#given no registry #when wake names only a deviceID #then it honestly refuses instead of guessing a host", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner()
    const port = createColdWakePort({ runner, agentDir })
    const result = await port.wake({ deviceID: "dev-ghost", __userConfirmed: true })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("unknown device")
    expect(calls).toEqual([])
  })

  test("#given a malformed registry file #when wake runs #then it fails closed with the registry path", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    writeFileSync(join(agentDir, "devices.json"), "{not json", "utf8")
    const { calls, runner } = makeRunner()
    const port = createColdWakePort({ runner, agentDir })
    const result = await port.wake({ deviceID: "dev-1", __userConfirmed: true })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("invalid device registry")
    expect(result.error).toContain(join(agentDir, "devices.json"))
    expect(calls).toEqual([])
  })
})

describe("cold-wake validation and runner failures", () => {
  test("#given ssh without a host #when wake runs #then it refuses and runs nothing", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner()
    const port = createColdWakePort({ runner, agentDir })
    const result = await port.wake({ via: "ssh", __userConfirmed: true })
    expect(result).toEqual({ ok: false, error: "ssh wake requires host" })
    expect(calls).toEqual([])
  })

  test("#given wol without a mac #when wake runs #then it refuses and sends nothing", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls: wolCalls, wolSend } = makeWolSend()
    const port = createColdWakePort({ wolSend, agentDir })
    const result = await port.wake({ via: "wol", __userConfirmed: true })
    expect(result).toEqual({ ok: false, error: "wol wake requires mac" })
    expect(wolCalls).toEqual([])
  })

  test("#given wol with an invalid mac #when wake runs #then it refuses before sending", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls: wolCalls, wolSend } = makeWolSend()
    const port = createColdWakePort({ wolSend, agentDir })
    const result = await port.wake({ mac: "zz:zz", via: "wol", __userConfirmed: true })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("invalid mac address")
    expect(wolCalls).toEqual([])
  })

  test("#given an ssh host that looks like an option #when wake runs #then it refuses before invoking ssh", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner()
    const port = createColdWakePort({ runner, agentDir })
    const result = await port.wake({ host: "-oProxyCommand=evil", __userConfirmed: true })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("invalid host")
    expect(calls).toEqual([])
  })

  test("#given an invalid via #when wake runs #then it refuses before invoking anything", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner()
    const port = createColdWakePort({ runner, agentDir })
    const result = await port.wake({ via: "carrier-pigeon" as ColdWakeTarget["via"], __userConfirmed: true })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("invalid via")
    expect(calls).toEqual([])
  })

  test("#given the runner exits nonzero #when wake runs #then the failure surfaces the exit and stderr", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { runner } = makeRunner({ status: 1, stdout: "", stderr: `Unit ${DEFAULT_COLD_WAKE_UNIT} could not be found.\n` })
    const port = createColdWakePort({ runner, agentDir })
    const result = await port.wake({ via: "systemd", __userConfirmed: true })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("exited 1")
    expect(result.error).toContain("could not be found")
  })

  test("#given the runner throws #when wake runs #then the spawn failure surfaces as data, not a throw", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const runner = (): ColdWakeRunResult => { throw new Error("spawn systemctl ENOENT") }
    const port = createColdWakePort({ runner, agentDir })
    const result = await port.wake({ via: "systemd", __userConfirmed: true })
    expect(result.ok).toBe(false)
    expect(result.error).toContain("ENOENT")
  })
})

describe("cold-wake status", () => {
  test("#given systemctl reports the unit loaded #when status runs #then it reports daemon present with the host service", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner({ status: 0, stdout: "LoadState=loaded\nActiveState=active\n" })
    const port = createColdWakePort({ runner, agentDir })
    const status: ColdWakeStatus = await port.status()
    expect(status.daemonPresent).toBe(true)
    expect(status.hostService).toBe(DEFAULT_COLD_WAKE_UNIT)
    expect(status.reason).toBeUndefined()
    expect(status.lastWakeAt).toBeUndefined()
    expect(calls).toEqual([{ command: "systemctl", args: ["--user", "show", DEFAULT_COLD_WAKE_UNIT, "--property=LoadState,ActiveState"] }])
  })

  test("#given systemctl reports the unit not loaded #when status runs #then it reports absent with a reason naming the unit", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { runner } = makeRunner({ status: 0, stdout: "LoadState=not-found\nActiveState=inactive\n" })
    const port = createColdWakePort({ runner, agentDir })
    const status = await port.status()
    expect(status.daemonPresent).toBe(false)
    expect(status.hostService).toBeNull()
    expect(status.reason).toContain(DEFAULT_COLD_WAKE_UNIT)
    expect(status.reason).toContain("not loaded")
  })

  test("#given the systemctl probe fails #when status runs #then it reports absent with the probe error as the reason", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { runner } = makeRunner({ status: 1, stdout: "", stderr: "Failed to connect to bus\n" })
    const port = createColdWakePort({ runner, agentDir })
    const status = await port.status()
    expect(status.daemonPresent).toBe(false)
    expect(status.hostService).toBeNull()
    expect(status.reason).toContain("Failed to connect to bus")
  })

  test("#given a successful wake happened on this port #when status runs #then it reports lastWakeAt", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const calls: RunnerCall[] = []
    const runner = (command: string, args: readonly string[]): ColdWakeRunResult => {
      calls.push({ command, args: [...args] })
      if (args.includes("show")) return { status: 0, stdout: "LoadState=loaded\nActiveState=active\n" }
      return { status: 0, stdout: "" }
    }
    const port = createColdWakePort({ runner, agentDir, now: () => "2026-12-13T00:00:00.000Z" })
    const woke = await port.wake({ via: "systemd", __userConfirmed: true })
    expect(woke.ok).toBe(true)
    expect(woke.wokeAt).toBe("2026-12-13T00:00:00.000Z")
    const status = await port.status()
    expect(status.daemonPresent).toBe(true)
    expect(status.lastWakeAt).toBe("2026-12-13T00:00:00.000Z")
  })
})

describe("cold-wake tools", () => {
  async function setup(deps: Parameters<typeof createColdWakeFeature>[0], agentDir: string) {
    const feature = createColdWakeFeature(deps)
    const ctx = makeFeatureContext(agentDir)
    const registration = await feature.init(ctx)
    return { feature, ctx, tools: registration.tools as Record<string, V1ToolDefinition> }
  }

  test("#given the feature #when initialized #then it registers both tools and publishes the port service", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { runner } = makeRunner()
    const { ctx, tools } = await setup({ runner }, agentDir)
    expect(Object.keys(tools)).toEqual(["cold_wake_status", "cold_wake"])
    const port = ctx.services.get("cold-wake.port") as ColdWakePort
    expect(typeof port.status).toBe("function")
    expect(typeof port.wake).toBe("function")
  })

  test("#given a loaded host service #when cold_wake_status runs #then it returns the status shape", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { runner } = makeRunner({ status: 0, stdout: "LoadState=loaded\nActiveState=active\n" })
    const { tools } = await setup({ runner }, agentDir)
    const result = (await tools["cold_wake_status"]!.execute({}, makeToolCtx())) as ColdWakeStatus
    expect(result.daemonPresent).toBe(true)
    expect(result.hostService).toBe(DEFAULT_COLD_WAKE_UNIT)
  })

  test("#given cold_wake without confirmation #when the tool runs #then it refuses and the runner is never called", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner()
    const { tools } = await setup({ runner }, agentDir)
    const result = (await tools["cold_wake"]!.execute({ host: "nas.local" }, makeToolCtx())) as ColdWakeResult
    expect(result).toEqual({ ok: false, error: "cold wake requires user confirmation" })
    expect(calls).toEqual([])
  })

  test("#given cold_wake with confirmation #when the tool runs #then it ssh-es the confirmed host", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const { calls, runner } = makeRunner()
    const { tools } = await setup({ runner }, agentDir)
    const result = (await tools["cold_wake"]!.execute({ host: "nas.local", __userConfirmed: true }, makeToolCtx())) as ColdWakeResult
    expect(result.ok).toBe(true)
    expect(calls).toEqual([{ command: "ssh", args: ["-o", "BatchMode=yes", "nas.local", "systemctl", "--user", "start", DEFAULT_COLD_WAKE_UNIT] }])
  })

  test("#given a registry under the context agentDir #when cold_wake names an unknown device #then the tool refuses honestly", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    writeRegistry(agentDir, [{ deviceID: "dev-1", host: "nas.local" }])
    const { calls, runner } = makeRunner()
    const { tools } = await setup({ runner }, agentDir)
    const result = (await tools["cold_wake"]!.execute({ deviceID: "dev-nope", __userConfirmed: true }, makeToolCtx())) as ColdWakeResult
    expect(result.ok).toBe(false)
    expect(result.error).toContain("unknown device: dev-nope")
    expect(calls).toEqual([])
  })

  test("#given an injected port #when the tool runs #then it delegates to that port", async () => {
    const agentDir = makeTempDir("omo-coldwake-")
    const seen: ColdWakeTarget[] = []
    const port: ColdWakePort = {
      status: async () => ({ daemonPresent: false, hostService: null, reason: "test double" }),
      wake: async (target) => { seen.push(target); return { ok: true, via: "systemd" } },
    }
    const { tools } = await setup({ port }, agentDir)
    const result = (await tools["cold_wake"]!.execute({ via: "systemd", __userConfirmed: true }, makeToolCtx())) as ColdWakeResult
    expect(result.ok).toBe(true)
    expect(seen).toEqual([{ via: "systemd", __userConfirmed: true }])
  })
})
