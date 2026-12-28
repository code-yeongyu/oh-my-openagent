import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createOnboardingComponent } from "./component"
import { OMO_SESSION_PROJECTS_RPC_METHOD } from "./session-history-rpc"
import { ONBOARDING_STATE_GET_RPC_METHOD } from "./state-rpc"
import * as state from "./state"
import { createOnboardingHarness, hermeticScanEnvironment } from "./test-harness"

// omo#15455: an engine run for a separate assistant identity (`contextFiles.agentDirOnly`) must never reach the owner's
// past coding-agent sessions. Onboarding is the only plugin surface that reads them, so under the switch it registers
// nothing at all: no tour, no session-history or understanding tool a model could call, no RPC. A declined consent is
// one click from that history; the switch makes it unreachable.
const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() ?? "", { recursive: true, force: true })
})

function component(dir: string, agentDirOnly: boolean) {
  return createOnboardingComponent({
    claimOnboarding: async () => state.claimOnboarding(dir),
    isOnboardingComplete: () => state.isOnboardingComplete(dir),
    releaseOnboarding: () => state.releaseOnboarding(dir),
    completeOnboarding: () => state.completeOnboarding(dir),
    resetOnboarding: () => state.resetOnboarding(dir),
    scan: async () => undefined,
    stateDir: dir,
    scanEnvironment: hermeticScanEnvironment(dir),
    agentDirOnly: () => agentDirOnly,
  })
}

test("#given agentDirOnly off #when onboarding registers #then its session-history tools and handlers exist", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omo-15455-onboarding-"))
  dirs.push(dir)
  const harness = createOnboardingHarness(dir, "session", "tui", component(dir, false))
  expect(harness.pi.tools.length).toBeGreaterThan(0)
  await expect(harness.rpc(ONBOARDING_STATE_GET_RPC_METHOD)).resolves.toBeDefined()
})

test("#given agentDirOnly on #when onboarding registers #then no tool, handler or RPC of it exists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "omo-15455-onboarding-"))
  dirs.push(dir)
  const harness = createOnboardingHarness(dir, "session", "tui", component(dir, true))
  expect(harness.pi.tools).toEqual([])
  for (const method of [ONBOARDING_STATE_GET_RPC_METHOD, OMO_SESSION_PROJECTS_RPC_METHOD]) {
    await expect(harness.rpc(method)).rejects.toThrow("no rpc handler registered")
  }
})
