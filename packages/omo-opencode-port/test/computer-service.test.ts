// given / when / then
import { describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ServiceComputerEngine, type DesktopServiceLike } from "../src/features/computer-service-engine.ts"
import { LocalEngineLocator, UNAVAILABLE_ENGINE_REASON, type ComputerEnginePort } from "../src/features/computer-use.ts"

const unavailableLocator: ComputerEnginePort = {
  async probe() { return { available: false, reason: UNAVAILABLE_ENGINE_REASON } },
  async run() { return { ok: false, error: UNAVAILABLE_ENGINE_REASON } },
  async stop(): Promise<void> {},
  async resume(): Promise<void> {},
}
import { createComputerUseFeature } from "../src/features/computer-use.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

function fakeService(windows: Array<Record<string, unknown>> = [{ id: "win-1" }]): { svc: DesktopServiceLike; calls: Array<[string, unknown]> } {
  const calls: Array<[string, unknown]> = []
  const svc: DesktopServiceLike = {
    async open() { calls.push(["open", {}]); return { backend: "fake" } },
    async call(method, params) {
      calls.push([method, params])
      if (method === "capabilities") return { backend: "fake", capture: true }
      if (method === "windows") return windows
      if (method === "capture") return { frame: "png-bytes", target: (params as Record<string, unknown>)["target"] }
      return { echoed: method }
    },
    async close() { calls.push(["close", {}]) },
  }
  return { svc, calls }
}

function locatorWithBinary(): LocalEngineLocator {
  const dir = mkdtempSync(join(tmpdir(), "omoport-svc-"))
  const bin = join(dir, "omo-computer-engine")
  const fs = require("node:fs") as typeof import("node:fs")
  fs.writeFileSync(bin, "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 })
  return new LocalEngineLocator({ env: { ...process.env, OMO_PORT_COMPUTER_ENGINE: bin } })
}

describe("ServiceComputerEngine (DesktopService behind port)", () => {
  test("#given fake service #when capabilities action #then ok and open called once before call", async () => {
    const { svc, calls } = fakeService()
    const eng = new ServiceComputerEngine({ locator: locatorWithBinary(), serviceFactory: () => svc })
    const out = await eng.run({ type: "capabilities" })
    expect(out.ok).toBe(true)
    expect((out.output as Record<string, unknown>)["backend"]).toBe("fake")
    expect(calls.map((c) => c[0])).toEqual(["open", "capabilities"])
    const again = await eng.run({ type: "capabilities" })
    expect(again.ok).toBe(true)
    expect(calls.filter((c) => c[0] === "open")).toHaveLength(1)
  })

  test("#given windows present #when capture action #then captures first window target", async () => {
    const { svc, calls } = fakeService([{ id: "win-42" }])
    const eng = new ServiceComputerEngine({ locator: locatorWithBinary(), serviceFactory: () => svc })
    const out = await eng.run({ type: "capture", target: "ignored-override" })
    expect(out.ok).toBe(true)
    const capCall = calls.find((c) => c[0] === "capture")!
    expect((capCall[1] as Record<string, unknown>)["target"]).toBe("win-42")
  })

  test("#given no windows #when capture #then honest error, no fake frame", async () => {
    const { svc } = fakeService([])
    const eng = new ServiceComputerEngine({ locator: locatorWithBinary(), serviceFactory: () => svc })
    const out = await eng.run({ type: "screenshot" })
    expect(out.ok).toBe(false)
    expect(out.error).toContain("no windows")
  })

  test("#given unavailable locator #when run #then exact D7 reason", async () => {
    const eng = new ServiceComputerEngine({ locator: unavailableLocator, serviceFactory: () => fakeService().svc })
    const out = await eng.run({ type: "capabilities" })
    expect(out).toEqual({ ok: false, error: "engine binary not provisioned; first-use download required (D7)" })
  })

  test("#given feature protocol=service #when computer_status #then available via located binary", async () => {
    const reg = await createComputerUseFeature({ protocol: "service", engineOptions: { env: { ...process.env, OMO_PORT_COMPUTER_ENGINE: locatorBinary() } } }).init(miniCtx())
    const status = reg.tools?.["computer_status"] as { execute(a: Record<string, unknown>): Promise<unknown> }
    const out = await status.execute({}) as Record<string, unknown>
    expect(out["available"]).toBe(true)
  })
})

function locatorBinary(): string {
  const dir = mkdtempSync(join(tmpdir(), "omoport-svc2-"))
  const bin = join(dir, "omo-computer-engine")
  const fs = require("node:fs") as typeof import("node:fs")
  fs.writeFileSync(bin, "#!/bin/sh\necho 2.0.0\n", { mode: 0o755 })
  return bin
}

function miniCtx(): FeatureContext {
  return {
    log: () => {}, location: { directory: "/tmp", worktree: "/tmp" }, options: {}, config: {},
    client: createFakeHost(),
    storage: { async get() { return undefined }, async set() {}, async delete() {} },
    paths: { agentDir: "/tmp", dataDir: "/tmp", projectDir: "/tmp" },
    injector: { async inject() { return { status: "dispatched" as const } }, async isActive() { return false } },
    services: new Map(), deferStartupWork: () => {},
  }
}

describe("ServiceComputerEngine real binary (env-gated)", () => {
  const REAL_BIN = process.env.OMO_PORT_REAL_ENGINE_BIN ?? ""
  test.skipIf(!REAL_BIN || !existsSync(REAL_BIN))("#given senpi binary #when capabilities via service #then ok", async () => {
    const eng = new ServiceComputerEngine({
      locator: new LocalEngineLocator({ env: { ...process.env, OMO_PORT_COMPUTER_ENGINE: REAL_BIN } }),
    })
    const out = await eng.run({ type: "capabilities" })
    expect(out.ok).toBe(true)
    await eng.stop()
  }, 60000)
})
