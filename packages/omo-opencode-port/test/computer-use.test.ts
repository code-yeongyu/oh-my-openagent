import { afterEach, describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import { classifyTier, createComputerUseFeature, NO_DOWNLOAD_URL_REASON, UNAVAILABLE_ENGINE_REASON, type ComputerAction, type ComputerEnginePort, type ComputerToolDefinition, type ComputerUseFeatureDeps, type EngineVersionRunner } from "../src/features/computer-use.ts"

class FakeEngine implements ComputerEnginePort {
  runCalls: ComputerAction[] = []
  stopCalls = 0
  resumeCalls = 0
  async probe(): Promise<{ available: boolean; reason?: string }> { return { available: true } }
  async run(action: ComputerAction): Promise<{ ok: boolean; output?: unknown; error?: string }> { this.runCalls.push(action); return { ok: true, output: { echoed: action } } }
  async stop(): Promise<void> { this.stopCalls += 1 }
  async resume(): Promise<void> { this.resumeCalls += 1 }
}

interface ToolResult { ok: boolean; tier?: string; error?: string; auditWritten?: boolean; available?: boolean; reason?: string; stopped?: boolean; resumed?: boolean; output?: unknown; path?: string; version?: string; installHint?: string; downloadAttempted?: boolean; downloadOk?: boolean; protocolInfo?: { selected: string; available: string[] } }
const tempDirs: string[] = []
function makeTempDir(prefix: string): string { const dir = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(dir); return dir }
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function makeFeatureContext(): FeatureContext {
  return {
    log: () => {}, location: { directory: "/tmp", worktree: "/tmp" }, options: {}, config: {},
    client: { session: { prompt: async () => null, promptAsync: async () => null, messages: async () => null, abort: async () => null } },
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp" },
    injector: { inject: async () => ({ status: "dispatched" }), isActive: async () => false },
    services: new Map<string, unknown>(), deferStartupWork: () => {},
  }
}
function makeToolCtx(agent?: string, sessionID = "ses-test"): ToolContext {
  return { sessionID, ...(agent !== undefined ? { agent } : {}), ask: async () => undefined, abort: () => {} }
}
async function setup(engine?: ComputerEnginePort) {
  const auditBase = makeTempDir("omo-computer-audit-")
  const feature = createComputerUseFeature({ ...(engine ? { engine } : {}), auditDir: auditBase })
  const registration = await feature.init(makeFeatureContext())
  return { feature, tools: registration.tools as Record<string, ComputerToolDefinition>, auditBase }
}
async function setupWithDeps(deps: ComputerUseFeatureDeps) {
  const auditBase = makeTempDir("omo-computer-audit-")
  const feature = createComputerUseFeature({ ...deps, auditDir: deps.auditDir ?? auditBase })
  const registration = await feature.init(makeFeatureContext())
  return { feature, tools: registration.tools as Record<string, ComputerToolDefinition>, auditBase }
}
const runnerReturning = (version: string): EngineVersionRunner => () => version
function sha256Hex(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex") }
function fakeFetchResponse(bytes: Uint8Array) {
  return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array(bytes).buffer as ArrayBuffer }
}
async function call(tool: ComputerToolDefinition, args: Record<string, unknown>, ctx?: ToolContext): Promise<ToolResult> {
  return (await tool.execute(args, ctx)) as ToolResult
}

describe("computer-use classifyTier", () => {
  describe("#given actions across tiers", () => {
    describe("#when classifyTier runs", () => {
      test("#then maps read actions to read", () => {
        const reads: unknown[] = ["screenshot", "capabilities", "list_windows", "get_cursor_position", "read_clipboard", "inspect_accessibility_tree", { type: "screenshot" }]
        for (const action of reads) expect(classifyTier(action)).toBe("read")
      })
      test("#then maps write actions and unknown actions to write", () => {
        const writes: unknown[] = ["click", "type_text", "press_key", "scroll_down", "open_app", "mystery_action", "", { action: "click" }]
        for (const action of writes) expect(classifyTier(action)).toBe("write")
      })
      test("#then maps destructive actions to destructive", () => {
        const destructive: unknown[] = ["delete_file", "remove_cache", "format_disk", "shutdown", "pay_invoice", "send_password", "wipe_disk", { action: "call", method: "delete" }]
        for (const action of destructive) expect(classifyTier(action)).toBe("destructive")
      })
    })
  })
})

describe("computer-use claims", () => {
  test("#given the factory #when inspected #then it claims the computer tools and skill", () => {
    const feature = createComputerUseFeature()
    expect(feature.name).toBe("computer-use")
    expect(feature.provides).toEqual(["computer"])
    expect(feature.claims?.tools).toEqual(["computer", "computer_status", "computer_stop", "computer_resume"])
    expect(feature.claims?.skills).toEqual(["computer-use"])
  })
})

describe("computer tool gating", () => {
  test("#given a destructive action without confirmation #when computer runs #then it refuses and never reaches the engine", async () => {
    const engine = new FakeEngine()
    const { tools, auditBase } = await setup(engine)
    const result = await call(tools["computer"]!, { action: "delete_file" }, makeToolCtx("main"))
    expect(result.ok).toBe(false)
    expect(result.tier).toBe("destructive")
    expect(result.error).toBe("destructive action requires user confirmation")
    expect(result.auditWritten).toBe(true)
    expect(engine.runCalls).toEqual([])
    const auditPath = join(auditBase, "ses-test", "audit.jsonl")
    expect(existsSync(auditPath)).toBe(true)
    expect(JSON.parse(readFileSync(auditPath, "utf8").trim().split("\n")[0]!).tier).toBe("destructive")
  })

  test("#given a destructive action with confirmation #when computer runs #then the engine receives it", async () => {
    const engine = new FakeEngine()
    const { tools } = await setup(engine)
    const result = await call(tools["computer"]!, { action: "delete_file", __userConfirmed: true }, makeToolCtx("main"))
    expect(result.ok).toBe(true)
    expect(engine.runCalls).toEqual(["delete_file"])
  })

  test("#given a background session #when a write action runs without confirmation #then it is denied", async () => {
    const engine = new FakeEngine()
    const { tools } = await setup(engine)
    const noAgent = await call(tools["computer"]!, { action: "click" }, makeToolCtx())
    expect(noAgent.ok).toBe(false)
    expect(noAgent.error).toContain("background")
    const flagged = await call(tools["computer"]!, { action: "click", __background: true }, makeToolCtx("main"))
    expect(flagged.ok).toBe(false)
    expect(flagged.error).toContain("background")
    expect(engine.runCalls).toEqual([])
  })

  test("#given a background session #when a write action runs with confirmation #then it is allowed", async () => {
    const engine = new FakeEngine()
    const { tools } = await setup(engine)
    const result = await call(tools["computer"]!, { action: "click", __userConfirmed: true }, makeToolCtx())
    expect(result.ok).toBe(true)
    expect(result.tier).toBe("write")
    expect(engine.runCalls).toEqual(["click"])
  })

  test("#given no tool context #when computer runs #then it still classifies the action", async () => {
    const engine = new FakeEngine()
    const { tools } = await setup(engine)
    const destructive = await call(tools["computer"]!, { action: "shutdown" }, undefined)
    expect(destructive.tier).toBe("destructive")
    expect(destructive.error).toBe("destructive action requires user confirmation")
    const read = await call(tools["computer"]!, { action: "screenshot" }, undefined)
    expect(read.ok).toBe(true)
    expect(read.tier).toBe("read")
  })
})

describe("computer status and control tools", () => {
  test("#given no engine in an empty agent dir #when computer_status probes #then it reports the D7 reason", async () => {
    const { tools } = await setupWithDeps({
      engineOptions: {
        env: {},
        agentDir: makeTempDir("omo-computer-agent-"),
        homeDir: makeTempDir("omo-computer-home-"),
        destDir: makeTempDir("omo-computer-dest-"),
      },
    })
    const status = await call(tools["computer_status"]!, {}, makeToolCtx("main"))
    expect(status.available).toBe(false)
    expect(status.reason).toBe(UNAVAILABLE_ENGINE_REASON)
    const run = await call(tools["computer"]!, { action: "screenshot" }, makeToolCtx("main"))
    expect(run.ok).toBe(false)
    expect(run.error).toContain("first-use download required (D7)")
  })

  test("#given an available engine #when computer_status runs #then it reports protocolInfo with the selected default protocol", async () => {
    const { tools } = await setup(new FakeEngine())
    const status = await call(tools["computer_status"]!, {}, makeToolCtx("main"))
    expect(status.available).toBe(true)
    expect(status.protocolInfo).toEqual({ selected: "port", available: ["port", "real", "service"] })
    expect(status.downloadAttempted).toBe(false)
  })

  test("#given protocol=service #when computer_status runs #then protocolInfo.selected is service", async () => {
    const { tools } = await setupWithDeps({ protocol: "service", engine: new FakeEngine() })
    const status = await call(tools["computer_status"]!, {}, makeToolCtx("main"))
    expect(status.protocolInfo).toEqual({ selected: "service", available: ["port", "real", "service"] })
  })

  test("#given no download URL configured #when computer_status finds no engine #then it includes the install hint and does not attempt a download", async () => {
    const { tools } = await setupWithDeps({
      engineOptions: {
        env: {},
        agentDir: makeTempDir("omo-computer-agent-"),
        homeDir: makeTempDir("omo-computer-home-"),
        destDir: makeTempDir("omo-computer-dest-"),
        runner: runnerReturning("1.2.3"),
      },
    })
    const status = await call(tools["computer_status"]!, {}, makeToolCtx("main"))
    expect(status.available).toBe(false)
    expect(status.reason).toBe(UNAVAILABLE_ENGINE_REASON)
    expect(status.installHint).toBe(NO_DOWNLOAD_URL_REASON)
    expect(status.downloadAttempted).toBe(false)
    expect(status.protocolInfo?.selected).toBe("port")
  })

  test("#given a download URL and fake fetch #when computer_status finds no engine #then it installs via ensureEngine and reports the outcome", async () => {
    // given
    const destDir = join(makeTempDir("omo-computer-install-"), "current")
    const bytes = new TextEncoder().encode("fake downloaded engine\n")
    const seenUrls: string[] = []
    const fetchImpl = (async (input: string | URL | Request) => {
      seenUrls.push(String(input))
      return fakeFetchResponse(bytes)
    }) as unknown as typeof fetch
    const { tools } = await setupWithDeps({
      downloadUrl: "https://example.invalid/omo-computer-engine",
      expectedSha256: sha256Hex(bytes),
      ensureEngineFetch: fetchImpl,
      engineOptions: {
        env: {},
        agentDir: makeTempDir("omo-computer-agent-"),
        homeDir: makeTempDir("omo-computer-home-"),
        destDir,
        runner: runnerReturning("3.2.1"),
      },
    })

    // when
    const status = await call(tools["computer_status"]!, {}, makeToolCtx("main"))

    // then
    const installedPath = join(destDir, "omo-computer-engine")
    expect(seenUrls).toEqual(["https://example.invalid/omo-computer-engine"])
    expect(status.available).toBe(true)
    expect(status.path).toBe(installedPath)
    expect(status.version).toBe("3.2.1")
    expect(status.downloadAttempted).toBe(true)
    expect(status.downloadOk).toBe(true)
    expect(status.protocolInfo).toEqual({ selected: "port", available: ["port", "real", "service"] })
    expect(existsSync(installedPath)).toBe(true)
    expect(readFileSync(installedPath, "utf8")).toBe("fake downloaded engine\n")
  })

  test("#given a download URL via engineOptions and a mismatching sha256 #when computer_status runs #then it reports downloadOk=false with the sha reason and installs nothing", async () => {
    // given
    const destDir = join(makeTempDir("omo-computer-install-"), "current")
    const bytes = new TextEncoder().encode("tampered engine\n")
    const fetchImpl = (async () => fakeFetchResponse(bytes)) as unknown as typeof fetch
    const { tools } = await setupWithDeps({
      ensureEngineFetch: fetchImpl,
      engineOptions: {
        env: {},
        agentDir: makeTempDir("omo-computer-agent-"),
        homeDir: makeTempDir("omo-computer-home-"),
        destDir,
        downloadUrl: "https://example.invalid/omo-computer-engine",
        expectedSha256: sha256Hex(new TextEncoder().encode("expected engine\n")),
        runner: runnerReturning("3.2.1"),
      },
    })

    // when
    const status = await call(tools["computer_status"]!, {}, makeToolCtx("main"))

    // then
    expect(status.available).toBe(false)
    expect(status.downloadAttempted).toBe(true)
    expect(status.downloadOk).toBe(false)
    expect(status.reason).toContain("sha256 mismatch")
    expect(status.protocolInfo?.available).toEqual(["port", "real", "service"])
    expect(existsSync(join(destDir, "omo-computer-engine"))).toBe(false)
  })

  test("#given stop and resume without confirmation #when they run #then the engine is untouched", async () => {
    const engine = new FakeEngine()
    const { tools } = await setup(engine)
    const stopped = await call(tools["computer_stop"]!, {}, makeToolCtx("main"))
    const resumed = await call(tools["computer_resume"]!, {}, makeToolCtx("main"))
    expect(stopped.ok).toBe(false)
    expect(stopped.error).toContain("user confirmation")
    expect(resumed.ok).toBe(false)
    expect(resumed.error).toContain("user confirmation")
    expect(engine.stopCalls).toBe(0)
    expect(engine.resumeCalls).toBe(0)
  })

  test("#given stop and resume with confirmation #when they run #then the engine receives each control", async () => {
    const engine = new FakeEngine()
    const { tools } = await setup(engine)
    const stopped = await call(tools["computer_stop"]!, { __userConfirmed: true }, makeToolCtx("main"))
    const resumed = await call(tools["computer_resume"]!, { __userConfirmed: true }, makeToolCtx("main"))
    expect(stopped.ok).toBe(true)
    expect(stopped.stopped).toBe(true)
    expect(resumed.ok).toBe(true)
    expect(resumed.resumed).toBe(true)
    expect(engine.stopCalls).toBe(1)
    expect(engine.resumeCalls).toBe(1)
  })
})
