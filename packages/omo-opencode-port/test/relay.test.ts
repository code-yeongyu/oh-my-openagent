// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRelayFeature, type RelayFeatureDeps } from "../src/features/relay.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeAgentDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omo-port-relay-"))
  tempDirs.push(dir)
  return dir
}

type Tool = { execute(args: Record<string, unknown>): Promise<unknown> }

function makeCtx(opts: { agentDir?: string; config?: unknown } = {}): {
  ctx: FeatureContext
  services: Map<string, unknown>
} {
  const services = new Map<string, unknown>()
  const ctx: FeatureContext = {
    log: () => undefined,
    location: { directory: "/tmp/proj", worktree: "/tmp/proj" },
    options: {},
    config: (opts.config ?? {}) as never,
    client: {
      session: {
        prompt: async () => null,
        promptAsync: async () => null,
        messages: async () => null,
        abort: async () => null,
      },
    },
    storage: {
      get: async () => undefined,
      set: async () => undefined,
      delete: async () => undefined,
    },
    paths: { agentDir: opts.agentDir ?? "/tmp/relay-agent-nonexistent", dataDir: "/tmp/relay-data", projectDir: "/tmp/proj" },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services,
    deferStartupWork: () => undefined,
  }
  return { ctx, services }
}

async function initRelay(ctx: FeatureContext, deps?: RelayFeatureDeps) {
  const feature = createRelayFeature(deps)
  const reg = await feature.init(ctx)
  return { feature, tools: reg.tools as Record<string, Tool>, commands: reg.commands as Record<string, unknown> }
}

function makeSigner() {
  const calls: Array<{ payload: unknown; recipientID: string }> = []
  return {
    calls,
    signEnvelope: async (payload: unknown, recipientID: string) => {
      calls.push({ payload, recipientID })
      return {
        v: 1,
        id: `env-${calls.length}`,
        jti: `jti-${calls.length}`,
        from: "self-device",
        to: recipientID,
        exp: Date.now() + 60_000,
        seq: calls.length,
        pub: "pubkey-self",
        payload,
        sig: `sig-${calls.length}`,
      }
    },
    status: async () => ({ mode: "local" as const, deviceID: "self-device" }),
  }
}

function makeQueue() {
  const entries: Array<Record<string, unknown>> = []
  return {
    entries,
    enqueueDelivery: async (entry: Record<string, unknown>) => {
      entries.push(entry)
      return { deliveryID: entry["deliveryID"] }
    },
    listDeliveries: async () => entries,
  }
}

function makeRemotePort() {
  const calls: Array<{ baseUrl: string; sessionID: string; text: string }> = []
  return {
    calls,
    prompt: async (baseUrl: string, sessionID: string, text: string) => {
      calls.push({ baseUrl, sessionID, text })
      return { queued: true, messageID: "msg-remote-1" }
    },
  }
}

function asRec(value: unknown): Record<string, unknown> {
  return value as Record<string, unknown>
}

describe("relay claims", () => {
  test("#given the factory #when inspected #then it claims the three tools, /relay, and the relay service", async () => {
    const { ctx } = makeCtx()
    const { feature, tools, commands } = await initRelay(ctx)
    expect(feature.name).toBe("relay")
    expect(feature.provides).toEqual(["relay"])
    expect(feature.claims).toEqual({
      tools: ["relay_status", "relay_dispatch", "relay_result"],
      commands: ["/relay"],
    })
    expect(Object.keys(tools).sort()).toEqual(["relay_dispatch", "relay_result", "relay_status"])
    expect(Object.keys(commands)).toEqual(["/relay"])
  })
})

describe("relay_dispatch confirmation gate", () => {
  test("#given signer and queue fakes #when dispatch runs without __userConfirmed #then refused before signing or queueing", async () => {
    const { ctx, services } = makeCtx()
    const signer = makeSigner()
    const queue = makeQueue()
    const { tools } = await initRelay(ctx, queue)
    services.set("device-relay", signer)

    const out = asRec(
      await tools["relay_dispatch"]!.execute({
        deviceID: "device-a",
        kind: "task",
        payload: { taskID: "t-1", title: "ship it" },
      }),
    )

    expect(out["error"]).toContain("__userConfirmed")
    expect(signer.calls).toEqual([])
    expect(queue.entries).toEqual([])
  })
})

describe("relay_dispatch direct delivery", () => {
  test("#given a configured baseUrl for the device #when dispatch is confirmed #then signed, queued, delivered direct, and recorded via direct", async () => {
    const { ctx, services } = makeCtx({
      config: { remotes: { "device-a": { baseUrl: "http://127.0.0.1:4096" } } },
    })
    const signer = makeSigner()
    const queue = makeQueue()
    const remote = makeRemotePort()
    const { tools } = await initRelay(ctx, queue)
    // Services registered after init: resolution must happen at call time.
    services.set("device-relay", signer)
    services.set("remote-sessions", remote)

    const payload = { sessionID: "ses-1", text: "hello remote" }
    const out = asRec(
      await tools["relay_dispatch"]!.execute({
        deviceID: "device-a",
        kind: "session.prompt",
        payload,
        __userConfirmed: true,
      }),
    )

    expect(out["via"]).toBe("direct")
    expect(out["delivered"]).toBe(true)
    expect(typeof out["deliveryID"]).toBe("string")
    expect(signer.calls).toEqual([{ payload, recipientID: "device-a" }])
    expect(queue.entries).toHaveLength(1)
    expect(queue.entries[0]).toMatchObject({
      deviceID: "device-a",
      toDevice: "device-a",
      kind: "session.prompt",
      status: "queued",
      signature: "sig-1",
    })
    expect(remote.calls).toEqual([{ baseUrl: "http://127.0.0.1:4096", sessionID: "ses-1", text: "hello remote" }])

    const result = asRec(await tools["relay_result"]!.execute({ deliveryID: out["deliveryID"] as string }))
    expect(result["status"]).toBe("acked")
    expect(result["via"]).toBe("direct")
  })
})

describe("relay_dispatch queued only", () => {
  test("#given no baseUrl for the device #when dispatch is confirmed #then queued only and the remote port is not called", async () => {
    const { ctx, services } = makeCtx()
    const signer = makeSigner()
    const queue = makeQueue()
    const remote = makeRemotePort()
    const { tools } = await initRelay(ctx, queue)
    services.set("device-relay", signer)
    services.set("remote-sessions", remote)

    const out = asRec(
      await tools["relay_dispatch"]!.execute({
        deviceID: "device-b",
        kind: "task",
        payload: { taskID: "t-2", title: "offline work" },
        __userConfirmed: true,
      }),
    )

    expect(out["via"]).toBe("queued")
    expect(out["delivered"]).toBe(false)
    expect(out["status"]).toBe("queued")
    expect(remote.calls).toEqual([])
    expect(queue.entries).toHaveLength(1)
    expect(queue.entries[0]).toMatchObject({ deviceID: "device-b", kind: "task" })
    expect(signer.calls).toHaveLength(1)
  })
})

describe("relay_result states", () => {
  test("#given a queued dispatch #when the queue entry flips to acked #then result reports queued then acked, and unknown ids stay unknown", async () => {
    const { ctx, services } = makeCtx()
    const signer = makeSigner()
    const queue = makeQueue()
    const { tools } = await initRelay(ctx, queue)
    services.set("device-relay", signer)

    const dispatched = asRec(
      await tools["relay_dispatch"]!.execute({
        deviceID: "device-c",
        kind: "wake",
        payload: { sessionID: "ses-9" },
        __userConfirmed: true,
      }),
    )
    const deliveryID = dispatched["deliveryID"] as string

    const queuedResult = asRec(await tools["relay_result"]!.execute({ deliveryID }))
    expect(queuedResult).toMatchObject({ deliveryID, status: "queued" })

    queue.entries[0]!["status"] = "acked"
    const ackedResult = asRec(await tools["relay_result"]!.execute({ deliveryID }))
    expect(ackedResult).toMatchObject({ deliveryID, status: "acked" })

    const unknownResult = asRec(await tools["relay_result"]!.execute({ deliveryID: "no-such-delivery" }))
    expect(unknownResult).toMatchObject({ deliveryID: "no-such-delivery", status: "unknown" })
  })
})

describe("relay_status", () => {
  test("#given no services and no registry file #when status runs #then honest zero counts with a reason", async () => {
    const agentDir = makeAgentDir()
    const { ctx } = makeCtx({ agentDir })
    const { tools } = await initRelay(ctx)

    const out = asRec(await tools["relay_status"]!.execute({}))

    expect(out["deviceCount"]).toBe(0)
    expect(out["fleetCount"]).toBe(0)
    expect(out["queued"]).toBe(0)
    expect(out["deviceRelayAvailable"]).toBe(false)
    expect(String(out["reason"])).toContain("no device registry")
  })

  test("#given a daemon registry file and one queued delivery #when status runs #then device and queued counts come from those sources", async () => {
    const agentDir = makeAgentDir()
    writeFileSync(
      join(agentDir, "devices.json"),
      `${JSON.stringify([
        { deviceID: "device-a", enrolledAt: "2026-01-01T00:00:00.000Z", host: "a.local" },
        { deviceID: "device-b", enrolledAt: "2026-01-01T00:00:00.000Z" },
      ])}\n`,
      "utf8",
    )
    const { ctx } = makeCtx({ agentDir })
    const { tools } = await initRelay(ctx, {
      listDeliveries: async () => [{ deliveryID: "d-1", status: "queued" }],
    })

    const out = asRec(await tools["relay_status"]!.execute({}))

    expect(out["deviceCount"]).toBe(2)
    expect(out["fleetCount"]).toBe(2)
    expect(out["queued"]).toBe(1)
    expect(out["queuedCount"]).toBe(1)
    const devices = out["devices"] as Array<Record<string, unknown>>
    expect(devices.map((d) => d["deviceID"])).toEqual(["device-a", "device-b"])
  })
})

describe("relay_dispatch guards", () => {
  test("#given no device-relay service #when dispatch is confirmed #then refused as unavailable and nothing is queued", async () => {
    const { ctx } = makeCtx()
    const queue = makeQueue()
    const { tools } = await initRelay(ctx, queue)

    const out = asRec(
      await tools["relay_dispatch"]!.execute({
        deviceID: "device-a",
        kind: "task",
        payload: { taskID: "t-3" },
        __userConfirmed: true,
      }),
    )

    expect(String(out["error"])).toContain("device-relay service unavailable")
    expect(queue.entries).toEqual([])
  })

  test("#given an invalid kind #when dispatch is confirmed #then refused before signing", async () => {
    const { ctx, services } = makeCtx()
    const signer = makeSigner()
    const queue = makeQueue()
    const { tools } = await initRelay(ctx, queue)
    services.set("device-relay", signer)

    const out = asRec(
      await tools["relay_dispatch"]!.execute({
        deviceID: "device-a",
        kind: "shell.exec",
        payload: {},
        __userConfirmed: true,
      }),
    )

    expect(String(out["error"])).toContain("kind must be one of")
    expect(signer.calls).toEqual([])
    expect(queue.entries).toEqual([])
  })

  test("#given a secret-shaped payload key #when dispatch is confirmed #then refused before signing", async () => {
    const { ctx, services } = makeCtx()
    const signer = makeSigner()
    const queue = makeQueue()
    const { tools } = await initRelay(ctx, queue)
    services.set("device-relay", signer)

    const out = asRec(
      await tools["relay_dispatch"]!.execute({
        deviceID: "device-a",
        kind: "task",
        payload: { apiToken: "must-not-leak" },
        __userConfirmed: true,
      }),
    )

    expect(String(out["error"])).toContain("secret refused")
    expect(signer.calls).toEqual([])
    expect(queue.entries).toEqual([])
  })
})
