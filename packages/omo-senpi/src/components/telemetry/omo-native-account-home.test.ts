import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  createWatchedTransport,
  inProject,
  registerProcess,
  seedDeadOwnerQueue,
  sentSeqs,
  trackedSidecar,
  turnEnd,
  writeInventory,
} from "./optout-purge.test-support"
import { withTempAgentDir } from "./telemetry.test-support"

// #14187: the account home a component is given decides the user's root off-switch for every record judged by its
// writer's config selection, the send gate included. Before, a selection naming no home fell back to the reading
// process's own home, so the same queue was sent or kept depending on the machine that ran it.
describe("omo-native account home for queued records", () => {
  test("#given the injected account home turns telemetry off #when a consented process sweeps #then a record naming no home is kept unsent and one naming its own home is sent", async () => {
    const offHome = mkdtempSync(join(tmpdir(), "omo-account-home-off-"))
    const ownHome = mkdtempSync(join(tmpdir(), "omo-account-home-own-"))
    try {
      mkdirSync(join(offHome, ".omo"), { recursive: true })
      writeFileSync(join(offHome, ".omo", "omo.jsonc"), JSON.stringify({ telemetry: { enabled: false } }))
      await withTempAgentDir(async (agentDir) => {
        writeInventory(agentDir)
        const stateDir = join(agentDir, "omo-senpi", "omo-native")
        seedDeadOwnerQueue(stateDir, {
          sessionHash: "hashed:account",
          scope: { cwd: "/repo", config: { OMO_PROFILE: "work" } },
        })
        seedDeadOwnerQueue(stateDir, {
          sessionHash: "hashed:own-home",
          scope: { cwd: "/repo", config: { OMO_PROFILE: "work", HOME: ownHome } },
        })
        const recorder = createWatchedTransport()
        const sidecar = trackedSidecar()

        const sweeper = await registerProcess({
          agentDir,
          recorder,
          env: { OMO_PROFILE: "work" },
          cwd: "/repo",
          options: {
            accountHomeDir: offHome,
            isConfigEnabled: (_cwd, env) => env.OMO_PROFILE === "work",
            loadRecovery: sidecar.load,
          },
        })
        await sweeper.dispatch("session_start", { type: "session_start", reason: "startup" }, inProject("now", "/repo"))
        await sweeper.dispatch("turn_end", turnEnd(), inProject("now", "/repo"))
        await recorder.summariesSent("hashed:own-home", 1)
        await sidecar.sendsSettled()

        expect(sentSeqs(recorder, "hashed:account")).toEqual([])
      })
    } finally {
      rmSync(offHome, { recursive: true, force: true })
      rmSync(ownHome, { recursive: true, force: true })
    }
  })
})
