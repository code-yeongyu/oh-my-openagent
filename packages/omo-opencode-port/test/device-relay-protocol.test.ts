import { describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext, StoragePort } from "../src/kernel/micro-feature.ts"
import {
  createDeviceRelayProtocolFeature,
  DeviceRelay,
  relayKeysPath,
  type DeviceRelayPort,
} from "../src/features/device-relay-protocol.ts"

class MemStorage implements StoragePort {
  readonly map = new Map<string, unknown>()
  async get(key: string): Promise<unknown> { return this.map.get(key) }
  async set(key: string, value: unknown): Promise<void> { this.map.set(key, value) }
  async delete(key: string): Promise<void> { this.map.delete(key) }
}
const client: HostClient = {
  session: { prompt: async () => ({}), promptAsync: async () => ({}), messages: async () => ({}), abort: async () => ({}) },
}
const toolCtx: ToolContext = { sessionID: "ses-1", ask: async () => undefined, abort: () => {} }
function makeCtx(agentDir: string): FeatureContext {
  return {
    log: () => {}, location: { directory: agentDir, worktree: agentDir }, options: {}, config: {}, client,
    storage: new MemStorage(), paths: { agentDir, dataDir: agentDir, projectDir: agentDir },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map(), deferStartupWork: () => {},
  }
}
function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}
function rec(v: unknown): Record<string, unknown> {
  if (typeof v !== "object" || v === null) throw new Error(`expected object, got ${String(v)}`)
  return v as Record<string, unknown>
}

describe("DeviceRelay envelope sign and verify", () => {
  it("given a fresh relay dir, when signing then verifying, then the round-trip is valid with the pinned envelope shape", async () => {
    const dir = tmp("omoport-relay-rt-")
    try {
      const relay = new DeviceRelay(dir)
      const before = Date.now()
      const env = await relay.signEnvelope({ hello: "world", n: 7 }, "peer-device-1")
      const after = Date.now()
      const envRec = rec(env)
      expect(envRec["v"]).toBe(1)
      expect(typeof envRec["id"]).toBe("string")
      expect((envRec["id"] as string).length).toBeGreaterThan(0)
      expect(typeof envRec["jti"]).toBe("string")
      expect((envRec["jti"] as string).length).toBeGreaterThan(0)
      expect(envRec["to"]).toBe("peer-device-1")
      expect(typeof envRec["from"]).toBe("string")
      expect((envRec["exp"] as number) - before).toBeGreaterThanOrEqual(60_000)
      expect((envRec["exp"] as number) - after).toBeLessThanOrEqual(60_000)
      expect(envRec["seq"]).toBe(1)
      expect(envRec["payload"]).toEqual({ hello: "world", n: 7 })
      expect(typeof envRec["sig"]).toBe("string")
      expect(Buffer.from(envRec["sig"] as string, "base64url").length).toBe(64)

      expect(await relay.verifyEnvelope(env)).toEqual({ valid: true })

      const second = await relay.signEnvelope({ hello: "again" }, "peer-device-1")
      expect(rec(second)["seq"]).toBe(2)
      expect(rec(second)["jti"]).not.toBe(envRec["jti"])
      expect(await relay.verifyEnvelope(second)).toEqual({ valid: true })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("given a signed envelope, when the payload is tampered with, then verification fails on the signature", async () => {
    const dir = tmp("omoport-relay-tamper-")
    try {
      const relay = new DeviceRelay({ agentDir: dir })
      const env = await relay.signEnvelope({ amount: 1 }, "peer-device-1")
      const tampered = JSON.parse(JSON.stringify(env)) as Record<string, unknown>
      tampered["payload"] = { amount: 999 }
      const verdict = await relay.verifyEnvelope(tampered)
      expect(verdict.valid).toBe(false)
      expect(verdict.reason).toBe("bad_signature")
      // The untouched envelope still verifies (the tamper attempt did not poison the replay cache).
      expect(await relay.verifyEnvelope(env)).toEqual({ valid: true })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("given a signed envelope, when the clock passes exp, then verification fails as expired", async () => {
    const dir = tmp("omoport-relay-expired-")
    try {
      let now = 1_700_000_000_000
      const relay = new DeviceRelay({ agentDir: dir, now: () => now })
      const env = await relay.signEnvelope({ hello: "world" }, "peer-device-1")
      now += 61_000
      const verdict = await relay.verifyEnvelope(env)
      expect(verdict.valid).toBe(false)
      expect(verdict.reason).toBe("expired")
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("given a verified envelope, when the same envelope is verified again, then the replay is rejected", async () => {
    const dir = tmp("omoport-relay-replay-")
    try {
      const relay = new DeviceRelay({ agentDir: dir })
      const env = await relay.signEnvelope({ hello: "world" }, "peer-device-1")
      expect(await relay.verifyEnvelope(env)).toEqual({ valid: true })
      const second = await relay.verifyEnvelope(env)
      expect(second.valid).toBe(false)
      expect(second.reason).toBe("replay")
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("given a sender and a separate receiver relay, when the receiver verifies, then the cross-instance envelope is valid", async () => {
    const senderDir = tmp("omoport-relay-sender-")
    const receiverDir = tmp("omoport-relay-receiver-")
    try {
      const sender = new DeviceRelay({ agentDir: senderDir })
      const receiver = new DeviceRelay({ agentDir: receiverDir })
      const env = await sender.signEnvelope({ rpc: "ping" }, "receiver-device")
      expect(await receiver.verifyEnvelope(env)).toEqual({ valid: true })
    } finally {
      rmSync(senderDir, { recursive: true, force: true })
      rmSync(receiverDir, { recursive: true, force: true })
    }
  })

  it("given a receiver pinning the wrong pubkey for the sender, when verifying, then verification fails instead of trusting the envelope pub", async () => {
    const senderDir = tmp("omoport-relay-pin-sender-")
    const receiverDir = tmp("omoport-relay-pin-receiver-")
    const impostorDir = tmp("omoport-relay-pin-impostor-")
    try {
      const sender = new DeviceRelay({ agentDir: senderDir })
      const env = await sender.signEnvelope({ rpc: "ping" }, "receiver-device")
      const impostor = new DeviceRelay({ agentDir: impostorDir })
      await impostor.status()
      const receiver = new DeviceRelay({
        agentDir: receiverDir,
        peers: { [sender.deviceID as string]: impostor.publicKeyB64Url as string },
      })
      const verdict = await receiver.verifyEnvelope(env)
      expect(verdict.valid).toBe(false)
      expect(verdict.reason).toBe("sender_key_mismatch")
    } finally {
      rmSync(senderDir, { recursive: true, force: true })
      rmSync(receiverDir, { recursive: true, force: true })
      rmSync(impostorDir, { recursive: true, force: true })
    }
  })

  it("given malformed envelopes, when verifying, then each is rejected as malformed data", async () => {
    const dir = tmp("omoport-relay-malformed-")
    try {
      const relay = new DeviceRelay({ agentDir: dir })
      const env = await relay.signEnvelope({ x: 1 }, "peer-device-1")
      const noSig = { ...env }
      delete noSig["sig"]
      expect(await relay.verifyEnvelope(noSig)).toEqual({ valid: false, reason: "malformed" })
      expect(await relay.verifyEnvelope({ ...env, v: 2 })).toEqual({ valid: false, reason: "malformed" })
      expect(await relay.verifyEnvelope({ ...env, seq: 0 })).toEqual({ valid: false, reason: "malformed" })
      const noPayload = { ...env }
      delete noPayload["payload"]
      expect(await relay.verifyEnvelope(noPayload)).toEqual({ valid: false, reason: "malformed" })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe("DeviceRelay status and key persistence", () => {
  it("given a fresh relay dir and an empty device-service state dir, when status runs, then it reports local mode with deviceID, daemonPath, and the not_installed reason", async () => {
    const dir = tmp("omoport-relay-status-")
    const stateDir = tmp("omoport-relay-state-")
    try {
      const relay = new DeviceRelay({ agentDir: dir, stateDir })
      const status = await relay.status()
      expect(status.mode).toBe("local")
      expect(typeof status.deviceID).toBe("string")
      expect((status.deviceID as string).length).toBe(22)
      expect(status.daemonPath).toContain(stateDir)
      expect(status.daemonPath).toContain("service.sock")
      expect(status.reason).toContain("not_installed")
      expect(status.reason).toContain("local signing available")
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it("given a signed envelope from a first relay instance, when a second instance reloads the same dir, then the pubkey and deviceID are identical and the keys file is mode 0600", async () => {
    const dir = tmp("omoport-relay-reload-")
    try {
      const first = new DeviceRelay({ agentDir: dir })
      await first.signEnvelope({ hello: "world" }, "peer-device-1")
      const firstStatus = await first.status()
      const firstPub = first.publicKeyB64Url
      expect(typeof firstPub).toBe("string")
      expect(Buffer.from(firstPub as string, "base64url").length).toBe(32)

      const keysPath = relayKeysPath(dir)
      expect(existsSync(keysPath)).toBe(true)
      expect(statSync(keysPath).mode & 0o777).toBe(0o600)
      const stored = JSON.parse(readFileSync(keysPath, "utf8")) as Record<string, unknown>
      expect(stored["publicKey"]).toBe(firstPub)
      expect(stored["deviceID"]).toBe(firstStatus.deviceID)

      const second = new DeviceRelay({ agentDir: dir })
      const secondStatus = await second.status()
      expect(second.publicKeyB64Url).toBe(firstPub)
      expect(secondStatus.deviceID).toBe(firstStatus.deviceID)
      // Sequence continues across reload instead of restarting at 1.
      const env = await second.signEnvelope({ hello: "resumed" }, "peer-device-1")
      expect(rec(env)["seq"]).toBe(2)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe("createDeviceRelayProtocolFeature", () => {
  it("given the pinned microlith shape, when created, then it provides device-relay-protocol and claims device_relay_status", () => {
    const feature = createDeviceRelayProtocolFeature()
    expect(feature.name).toBe("device-relay-protocol")
    expect(feature.apiVersion).toBe(1)
    expect(feature.provides).toEqual(["device-relay-protocol"])
    expect(feature.claims).toEqual({ tools: ["device_relay_status"] })
  })

  it("given a feature wired to a tmp agent dir, when init runs, then the device-relay service is registered and the status tool returns relay status", async () => {
    const dir = tmp("omoport-relay-feature-")
    const stateDir = tmp("omoport-relay-feature-state-")
    try {
      const ctx = makeCtx(dir)
      const reg = await createDeviceRelayProtocolFeature({ stateDir }).init(ctx)
      const service = ctx.services.get("device-relay") as DeviceRelayPort | undefined
      expect(service).toBeInstanceOf(DeviceRelay)

      const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
      const tool = tools?.["device_relay_status"]
      if (!tool) throw new Error("missing tool device_relay_status")
      const out = rec(await tool.execute({}, toolCtx))
      expect(out["mode"]).toBe("local")
      expect(typeof out["deviceID"]).toBe("string")
      expect(String(out["daemonPath"])).toContain(stateDir)
      // The tool result is the service status verbatim.
      expect(out).toEqual(rec(await (service as DeviceRelayPort).status()))
    } finally {
      rmSync(dir, { recursive: true, force: true })
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it("given an injected relay port, when init runs, then that exact port is registered as the device-relay service", async () => {
    const dir = tmp("omoport-relay-feature-injected-")
    try {
      const fake: DeviceRelayPort = {
        status: async () => ({ mode: "local" as const, deviceID: "fake-device", daemonPath: "/tmp/fake.sock" }),
        signEnvelope: async () => { throw new Error("unused") },
        verifyEnvelope: async () => ({ valid: false, reason: "unused" }),
      }
      const ctx = makeCtx(dir)
      const reg = await createDeviceRelayProtocolFeature({ relay: fake }).init(ctx)
      expect(ctx.services.get("device-relay")).toBe(fake)
      const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
      const tool = tools?.["device_relay_status"]
      if (!tool) throw new Error("missing tool device_relay_status")
      expect(await tool.execute({}, toolCtx)).toEqual({
        mode: "local", deviceID: "fake-device", daemonPath: "/tmp/fake.sock",
      })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
