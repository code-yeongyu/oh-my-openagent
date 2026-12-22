import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { afterEach, describe, expect, test } from "bun:test"

import { composeHostTaskLifecycle } from "../../lifecycle/compose-host-task-lifecycle"
import { NO_HOST_ENDPOINT } from "../../lifecycle/host-session"
import { cleanupProjects, settings, tempStore } from "../../lifecycle/__fixtures__/lifecycle-fakes"

const REPO_ROOT = resolve(import.meta.dir, "../../../../..")
const TEST_WORLD_PATH = resolve(
  REPO_ROOT,
  "packages/senpi-task/src/runners/rpc-host/__fixtures__/real-host-recovery-world.ts",
)
const ENGINE_WIRING_PATH = resolve(REPO_ROOT, "packages/omo-senpi/src/components/task/engine-host-wiring.ts")
const ENGINE_PATH = resolve(REPO_ROOT, "packages/omo-senpi/src/components/task/engine.ts")

afterEach(cleanupProjects)

describe("real-host-recovery-world shares the product engine lifecycle composition (#17468)", () => {
  test("#given the product engine and recovery test world #when both assemble lifecycle and destruction ports #then both call composeHostTaskLifecycle with hostSessionCancel wired and test world keeps 50ms closeGraceMs", () => {
    // given
    const testWorldSource = readFileSync(TEST_WORLD_PATH, "utf8")
    const engineWiringSource = readFileSync(ENGINE_WIRING_PATH, "utf8")
    const engineSource = readFileSync(ENGINE_PATH, "utf8")

    // then: both product and test world use the ONE shared composition factory
    expect(engineWiringSource).toContain("composeHostTaskLifecycle(")
    expect(testWorldSource).toContain("composeHostTaskLifecycle(")
    expect(engineSource).not.toContain("destroyResidentTask: async () => {}")
    expect(testWorldSource).not.toContain("destroyResidentTask: async () => {}")
    // Deliberate 50ms cliff stays in the test world to continuously exercise late-reply / takeover paths (#17468).
    expect(testWorldSource).toContain("closeGraceMs: 50")
  })

  test("#given composeHostTaskLifecycle #when assembled with an agentDir #then destruction exposes destroyResidentTask, parkTerminalResident, and hostSessionCancel", () => {
    // given
    const store = tempStore()
    const { lifecycle, destruction } = composeHostTaskLifecycle({
      store,
      registry: { get: () => undefined, entries: () => [], forget: () => undefined, hasPendingSends: () => false },
      config: settings({ default_concurrency: 2, max_depth: 1 }),
      hostEndpoint: NO_HOST_ENDPOINT,
      agentDir: store.stateDir,
    })
    try {
      // then
      expect(typeof destruction.destroyResidentTask).toBe("function")
      expect(typeof destruction.parkTerminalResident).toBe("function")
      expect(destruction.hostSessionCancel).toBeDefined()
      expect(typeof destruction.hostSessionCancel?.capture).toBe("function")
      expect(typeof destruction.hostSessionCancel?.end).toBe("function")
      expect(typeof destruction.hostSessionCancel?.drive).toBe("function")
    } finally {
      lifecycle.dispose?.()
    }
  })
})
