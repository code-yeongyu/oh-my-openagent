import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import {
  createComputerUseFeature,
  ENGINE_RPC_MALFORMED_ERROR,
  ENGINE_RPC_TIMEOUT_ERROR,
  LocalEngineLocator,
  RpcComputerEngine,
  UNAVAILABLE_ENGINE_REASON,
  type ComputerToolDefinition,
} from "../src/features/computer-use.ts"

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
const savedLogEnv = process.env.FAKE_ENGINE_LOG
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (savedLogEnv === undefined) delete process.env.FAKE_ENGINE_LOG
  else process.env.FAKE_ENGINE_LOG = savedLogEnv
})

function writeExecutable(dir: string, name: string, content: string): string {
  const path = join(dir, name)
  writeFileSync(path, content)
  chmodSync(path, 0o755)
  return path
}

const GOOD_ENGINE = String.raw`#!/usr/bin/env node
const fs = require("fs")
const readline = require("readline")
if (process.argv.includes("--version")) { process.stdout.write("9.9.9\n"); process.exit(0) }
const logPath = process.env.FAKE_ENGINE_LOG || ""
const rl = readline.createInterface({ input: process.stdin })
rl.on("line", (line) => {
  if (logPath) { try { fs.appendFileSync(logPath, line + "\n") } catch (err) { void err } }
  let msg
  try { msg = JSON.parse(line) } catch (err) { void err; return }
  let reply
  if (msg.method === "hello") reply = { jsonrpc: "2.0", id: msg.id, ok: true, version: "9.9.9" }
  else if (msg.method === "action") reply = { jsonrpc: "2.0", id: msg.id, ok: true, echo: msg.params }
  else if (msg.method === "stop") reply = { jsonrpc: "2.0", id: msg.id, ok: true }
  else if (msg.method === "resume") reply = { jsonrpc: "2.0", id: msg.id, ok: true }
  else reply = { jsonrpc: "2.0", id: msg.id, ok: false, error: "unknown method" }
  process.stdout.write(JSON.stringify(reply) + "\n")
})
`

const MALFORMED_ENGINE = String.raw`#!/usr/bin/env node
if (process.argv.includes("--version")) { process.stdout.write("1.2.3\n"); process.exit(0) }
process.stdout.write("this is not json {{{\n")
setInterval(() => {}, 1000)
`

const SILENT_ENGINE = String.raw`#!/usr/bin/env node
if (process.argv.includes("--version")) { process.stdout.write("1.2.3\n"); process.exit(0) }
setInterval(() => {}, 1000)
`

function makeRpcEngine(binPath: string, timeoutMs?: number): RpcComputerEngine {
  return new RpcComputerEngine({
    locator: new LocalEngineLocator({
      env: { OMO_PORT_COMPUTER_ENGINE: binPath },
      agentDir: makeTempDir("omo-rpc-agent-"),
      homeDir: makeTempDir("omo-rpc-home-"),
      // Generous locator budget: a cold node shebang startup can exceed the 3s default.
      timeoutMs: 10_000,
    }),
    // Generous RPC budget for the same cold-start reason; the silent-engine test overrides it.
    timeoutMs: timeoutMs ?? 10_000,
    controlTimeoutMs: 10_000,
  })
}

function readLogLines(logPath: string): Record<string, unknown>[] {
  if (!existsSync(logPath)) return []
  return readFileSync(logPath, "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as Record<string, unknown>)
}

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

describe("RpcComputerEngine over a real spawned fake engine", () => {
  test("#given a fake NDJSON engine binary #when probe runs #then it reports available with version 9.9.9", async () => {
    // given
    const binPath = writeExecutable(makeTempDir("omo-rpc-bin-"), "omo-computer-engine", GOOD_ENGINE)
    const engine = makeRpcEngine(binPath)

    // when
    const probe = await engine.probe()

    // then
    expect(probe.available).toBe(true)
    expect(probe.path).toBe(binPath)
    expect(probe.version).toBe("9.9.9")
  }, 15_000)

  test("#given a fake NDJSON engine binary #when run sends a screenshot action #then it returns the echoed params", async () => {
    // given
    const binPath = writeExecutable(makeTempDir("omo-rpc-bin-"), "omo-computer-engine", GOOD_ENGINE)
    const logPath = join(makeTempDir("omo-rpc-log-"), "engine.log")
    process.env.FAKE_ENGINE_LOG = logPath
    const engine = makeRpcEngine(binPath)

    // when
    const result = await engine.run({ type: "screenshot" })

    // then
    expect(result.ok).toBe(true)
    const output = result.output as { echo?: unknown }
    expect(output.echo).toEqual({ type: "screenshot" })
    const lines = readLogLines(logPath)
    expect(lines.map((line) => line.method)).toEqual(["hello", "action"])
    expect(lines[0]?.params).toEqual({ client: "omo-opencode-port" })
    expect(lines[1]?.params).toEqual({ type: "screenshot" })
  }, 15_000)

  test("#given a fake NDJSON engine binary #when stop runs #then the engine receives the stop method", async () => {
    // given
    const binPath = writeExecutable(makeTempDir("omo-rpc-bin-"), "omo-computer-engine", GOOD_ENGINE)
    const logPath = join(makeTempDir("omo-rpc-log-"), "engine.log")
    process.env.FAKE_ENGINE_LOG = logPath
    const engine = makeRpcEngine(binPath)

    // when
    await engine.stop()

    // then
    expect(readLogLines(logPath).map((line) => line.method)).toEqual(["hello", "stop"])
  }, 15_000)

  test("#given no engine binary anywhere #when run runs #then it returns the exact D7 unavailable error", async () => {
    // given
    const engine = new RpcComputerEngine({
      locator: new LocalEngineLocator({
        env: {},
        agentDir: makeTempDir("omo-rpc-agent-"),
        homeDir: makeTempDir("omo-rpc-home-"),
      }),
    })

    // when
    const result = await engine.run({ type: "screenshot" })

    // then
    expect(result).toEqual({ ok: false, error: UNAVAILABLE_ENGINE_REASON })
  })

  test("#given the computer tool #when a destructive action runs without confirmation #then it is refused before any RPC reaches the engine", async () => {
    // given
    const binPath = writeExecutable(makeTempDir("omo-rpc-bin-"), "omo-computer-engine", GOOD_ENGINE)
    const logPath = join(makeTempDir("omo-rpc-log-"), "engine.log")
    process.env.FAKE_ENGINE_LOG = logPath
    const feature = createComputerUseFeature({
      engine: makeRpcEngine(binPath),
      auditDir: makeTempDir("omo-rpc-audit-"),
    })
    const registration = await feature.init(makeFeatureContext())
    const tools = registration.tools as Record<string, ComputerToolDefinition>
    const ctx: ToolContext = { sessionID: "ses-rpc", agent: "main", ask: async () => undefined, abort: () => {} }

    // when
    const result = (await tools["computer"]!.execute({ action: "delete everything" }, ctx)) as { ok: boolean; tier?: string; error?: string }

    // then
    expect(result.ok).toBe(false)
    expect(result.tier).toBe("destructive")
    expect(result.error).toBe("destructive action requires user confirmation")
    const logged = existsSync(logPath) ? readFileSync(logPath, "utf8") : ""
    expect(logged).not.toContain("delete everything")
    expect(readLogLines(logPath).some((line) => line.method === "action")).toBe(false)
  })

  test("#given an engine that prints garbage #when run runs #then it honestly reports a malformed response quickly", async () => {
    // given
    const binPath = writeExecutable(makeTempDir("omo-rpc-bin-"), "omo-computer-engine", MALFORMED_ENGINE)
    const engine = makeRpcEngine(binPath)

    // when
    const started = Date.now()
    const result = await engine.run({ type: "screenshot" })
    const elapsedMs = Date.now() - started

    // then
    expect(result).toEqual({ ok: false, error: ENGINE_RPC_MALFORMED_ERROR })
    expect(elapsedMs).toBeLessThan(10_000)
  }, 15_000)

  test("#given an engine that never replies #when run runs #then it honestly reports a timeout", async () => {
    // given
    const binPath = writeExecutable(makeTempDir("omo-rpc-bin-"), "omo-computer-engine", SILENT_ENGINE)
    const engine = makeRpcEngine(binPath, 300)

    // when
    const result = await engine.run({ type: "screenshot" })

    // then
    expect(result).toEqual({ ok: false, error: ENGINE_RPC_TIMEOUT_ERROR })
  }, 15_000)
})
