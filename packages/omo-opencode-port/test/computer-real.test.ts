// given / when / then
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createComputerUseFeature } from "../src/features/computer-use.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import { createFakeHost } from "../src/testing/fake-host.ts"

const REAL_BIN = process.env.OMO_PORT_REAL_ENGINE_BIN ?? ""
const tempDirs: string[] = []
function makeTempDir(prefix: string): string { const dir = mkdtempSync(join(tmpdir(), prefix)); tempDirs.push(dir); return dir }
afterEach(() => { for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function ctx(): FeatureContext {
  return {
    log: () => {}, location: { directory: "/tmp", worktree: "/tmp" }, options: {}, config: {},
    client: createFakeHost(), storage: {
      async get() { return undefined }, async set() {}, async delete() {},
    },
    paths: { agentDir: "/tmp", dataDir: "/tmp", projectDir: "/tmp" },
    injector: { async inject() { return { status: "dispatched" as const } }, async isActive() { return false } },
    services: new Map(), deferStartupWork: () => {},
  }
}

describe("computer real-engine RPC", () => {
  test("#given no engine in an empty agent dir #when protocol=real feature probes #then honest D7 unavailable (not a silent skip)", async () => {
    const reg = await createComputerUseFeature({
      protocol: "real",
      engineOptions: {
        env: {},
        agentDir: makeTempDir("omo-computer-agent-"),
        homeDir: makeTempDir("omo-computer-home-"),
        destDir: makeTempDir("omo-computer-dest-"),
      },
    }).init(ctx())
    const status = reg.tools?.["computer_status"] as { execute(a: Record<string, unknown>): Promise<unknown> }
    const out = await status.execute({})
    expect(JSON.stringify(out)).toContain("engine binary not provisioned; first-use download required (D7)")
  })

  // Named SKIP when no real binary is configured (evidence run sets the env);
  // the first test above still asserts the honest unavailable path either way.
  test.skipIf(!REAL_BIN)("#given real Rust binary via env #when capabilities action runs #then ok with backend=fake output", async () => {
    // given
    expect(existsSync(REAL_BIN)).toBe(true)
    const reg = await createComputerUseFeature({ protocol: "real", engineBackend: "fake" }).init(ctx())
    const tool = reg.tools?.["computer"] as { execute(a: Record<string, unknown>, c?: unknown): Promise<unknown> }
    // when
    const out = await tool.execute({ action: { type: "capabilities" } }, { sessionID: "ses-real" }) as Record<string, unknown>
    // then
    expect(out["ok"]).toBe(true)
    const output = out["output"] as Record<string, unknown>
    expect(output["backend"]).toBe("fake")
  }, 30000)
})
