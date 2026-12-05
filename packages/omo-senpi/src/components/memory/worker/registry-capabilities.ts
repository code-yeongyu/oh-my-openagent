import {
  getBundledModelCapabilitiesSnapshot,
  getModelCapabilities,
  type ModelCapabilities,
  type ModelCapabilitiesSnapshot,
  type RegistryModelFacts,
} from "@oh-my-opencode/model-core"

const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const
const EXTENDED_THINKING_LEVELS = new Set<string>(["xhigh", "max"])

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
 * Senpi's rule for a registry model's thinking levels: none without `reasoning`; a level mapped to null
 * is unsupported; the extended tiers (`xhigh`, `max`) only when the map names them.
 */
function supportedThinkingLevels(reasoning: boolean, thinkingLevelMap: unknown): string[] {
  if (!reasoning) return []
  const map = isRecord(thinkingLevelMap) ? thinkingLevelMap : undefined
  return THINKING_LEVELS.filter((level) => {
    const mapped = map?.[level]
    if (mapped === null) return false
    return EXTENDED_THINKING_LEVELS.has(level) ? mapped !== undefined : true
  })
}

/** The capability facts a senpi registry entry (`registry.find` / `registry.getAvailable()`) states. */
export function readRegistryModelFacts(entry: unknown): RegistryModelFacts | undefined {
  if (!isRecord(entry)) return undefined
  const { contextWindow, maxTokens, reasoning } = entry
  return {
    ...(typeof contextWindow === "number" ? { contextWindow } : {}),
    ...(typeof maxTokens === "number" ? { maxOutputTokens: maxTokens } : {}),
    ...(typeof reasoning === "boolean"
      ? { reasoning, thinkingLevels: supportedThinkingLevels(reasoning, entry.thinkingLevelMap) }
      : {}),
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
