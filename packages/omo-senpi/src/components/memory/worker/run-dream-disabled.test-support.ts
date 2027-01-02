import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { loadSenpiOmoConfig } from "../../config-resolution"
import { CapturedCompletionApi } from "./runner.test-support"
import { finalizationFixture } from "./run-finalization.test-support"
import { updateRunLedger } from "./run-artifacts"
import type { DreamOrigin } from "@oh-my-opencode/memory-core"
import { createMemoryIdentityContext } from "../context"
import { createIdentityRuntime } from "../identity-runtime"
import { componentContext, loadedMemoryConfig, memorySettings } from "../memory.test-support"

export async function pending(origin: DreamOrigin | "reflection", landed = false) {
  const reflection = origin === "reflection"
  const item = await finalizationFixture(landed, undefined, reflection ? undefined : origin)
  const { identity, runDir, validation } = item
  await updateRunLedger(join(runDir, "ledger.json"), {
    startedAt: new Date().toISOString(),
    ...(reflection
      ? { kind: "reflection" as const, trigger: "step-count" as const }
      : { kind: "dream" as const, trigger: "dream" as const, origin }),
    ...(origin === "shutdown"
      ? {}
      : {
          finalizePhase: "validated",
          validatedTipSha: validation.tipSha,
          validatedChangedPaths: validation.changedPaths,
        }),
  })
  const { logger, logs } = componentContext()
  const settings = memorySettings()
  settings.reflection.trigger.step_count = 1
  const warnings: string[] = []
  const live = {
    sessionId: "first",
    api: new CapturedCompletionApi(),
    ui: { notify: (_message: string, level: string) => warnings.push(level) },
  }
  const config = { read: () => loadedMemoryConfig(settings) }
  const file = (text?: string | null | Error) => {
    if (text instanceof Error) {
      config.read = () => {
        throw text
      }
      return
    }
    config.read = () =>
      loadSenpiOmoConfig({
        cwd: item.root,
        env: { HOME: item.root },
        fileSystem: {
          existsSync: (path) => text !== undefined && path === join(item.root, ".omo", "omo.json"),
          readFileSync: () => {
            if (text === null || text === undefined) throw new Error("EACCES")
            return text
          },
        },
      })
  }
  const runtime = createIdentityRuntime(
    createMemoryIdentityContext({
      identity: identity.id,
      identityPaths: identity.paths,
      binding: { identity: identity.id, repoPathHash: "hash", boundAt: 1 },
    }),
    {
      loadConfig: () => config.read(),
      liveSession: () => live,
      cwd: () => item.root,
      resolveModelRegistry: () => undefined,
      logger,
    },
  )
  const disable = () => {
    settings.agents[identity.id] = { [reflection ? "reflection" : "dream"]: { enabled: false } }
  }
  return {
    ...item,
    runtime,
    file,
    live,
    warnings,
    logs,
    disable,
    final: async () => JSON.parse(await readFile(join(runDir, "final.json"), "utf8")),
  }
}
