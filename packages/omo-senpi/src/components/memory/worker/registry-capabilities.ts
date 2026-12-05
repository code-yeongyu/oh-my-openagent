import { type Api, getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai"
import {
  getBundledModelCapabilitiesSnapshot,
  getModelCapabilities,
  type ModelCapabilities,
  type ModelCapabilitiesSnapshot,
  type RegistryModelFacts,
} from "@oh-my-opencode/model-core"

// Senpi ships no models.dev JSON (1.1 MB); its bundled fallback is model-core's curated snapshot entries.
let bundledFallbackSnapshot: ModelCapabilitiesSnapshot | undefined

function bundledFallback(): ModelCapabilitiesSnapshot {
  bundledFallbackSnapshot ??= getBundledModelCapabilitiesSnapshot({ generatedAt: "", sourceUrl: "", models: {} })
  return bundledFallbackSnapshot
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * The thinking levels senpi itself offers for a registry model (#16256): senpi-ai's own rule, map and
 * id inference included, so this never drifts from the host. `off` is not a level the model offers.
 */
function supportedThinkingLevels(entry: Record<string, unknown>): string[] {
  return getSupportedThinkingLevels(entry as unknown as Model<Api>).filter((level) => level !== "off")
}

/** The capability facts a senpi registry entry (`registry.find` / `registry.getAvailable()`) states. */
function readRegistryModelFacts(entry: unknown): RegistryModelFacts | undefined {
  if (!isRecord(entry)) return undefined
  const { contextWindow, maxTokens, reasoning } = entry
  return {
    ...(typeof contextWindow === "number" ? { contextWindow } : {}),
    ...(typeof maxTokens === "number" ? { maxOutputTokens: maxTokens } : {}),
    ...(typeof reasoning === "boolean" ? { reasoning, thinkingLevels: supportedThinkingLevels(entry) } : {}),
  }
}

/** One registry model's capabilities (#16248): the registry entry first, the bundled snapshot as fallback. */
export function registryModelCapabilities(provider: string, modelId: string, entry: unknown): ModelCapabilities {
  return getModelCapabilities({
    providerID: provider,
    modelID: modelId,
    registryModel: readRegistryModelFacts(entry),
    bundledSnapshot: bundledFallback(),
  })
}
