import { describe, expect, test } from "bun:test"

import { SettingsManager } from "../../../senpi-test-runtime"
import { ENGINE_DEFAULTS, type EngineDefaultKey } from "./engine"
import { ENGINE_DEFAULT_FALLBACK_CHAINS } from "./engine-fallback-chains"

describe("engine defaults parity", () => {
  const engine = SettingsManager.inMemory({})
  const compaction = engine.getCompactionSettings()
  const retry = engine.getRetryFallbackSettings()
  const answers: Record<EngineDefaultKey, unknown> = {
    "compaction.enabled": engine.getCompactionEnabled(),
    "compaction.speculativeEnabled": compaction.speculativeEnabled,
    "compaction.speculativeFraction": compaction.speculativeFraction,
    "compaction.speculativeCooldownMs": compaction.speculativeCooldownMs,
    "compaction.idleCompactionEnabled": compaction.idleCompactionEnabled,
    "compaction.reserveTokens": compaction.reserveTokens,
    "compaction.keepRecentTokens": compaction.keepRecentTokens,
    "retry.modelFallback": retry.modelFallback,
    "retry.fallbackRevertPolicy": retry.revertPolicy,
  }

  test("#given the SDK's default table #when a fresh in-memory SettingsManager is asked #then every default is the engine's", () => {
    expect(answers).toEqual({ ...ENGINE_DEFAULTS })
  })

  test("#given the SDK's fallback policy #when the engine resolves chains with no settings #then forbidden Astra fallback edges are absent", () => {
    expect(ENGINE_DEFAULT_FALLBACK_CHAINS).not.toHaveProperty("gpt-6.2-astra")
    expect(ENGINE_DEFAULT_FALLBACK_CHAINS).not.toHaveProperty("gpt-6.3-astra")
    expect(Object.values(ENGINE_DEFAULT_FALLBACK_CHAINS).flat()).not.toContain("gpt-6.2-astra")
    expect(Object.values(ENGINE_DEFAULT_FALLBACK_CHAINS).flat()).not.toContain("gpt-6.3-astra")
    expect(retry.chains["claude-opus-5-5"]).not.toContain("gpt-6.2-astra")
    expect(retry.chains["claude-opus-5-5"]).not.toContain("gpt-6.3-astra")
  })
})
