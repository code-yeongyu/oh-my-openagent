import type { ModelMetadata, ProviderCache } from "../provider-cache"

export type ModelCapabilitiesSnapshotEntry = {
  id: string
  family?: string
  reasoning?: boolean
  temperature?: boolean
  toolCall?: boolean
  modalities?: {
    input?: string[]
    output?: string[]
  }
  limit?: {
    context?: number
    input?: number
    output?: number
  }
}

export type ModelCapabilitiesSnapshot = {
  generatedAt: string
  sourceUrl: string
  models: Record<string, ModelCapabilitiesSnapshotEntry>
}

export type ModelCapabilitiesDiagnostics = {
  resolutionMode: "registry-backed" | "snapshot-backed" | "alias-backed" | "heuristic-backed" | "unknown"
  canonicalization: {
    source: "canonical" | "exact-alias" | "pattern-alias"
    ruleID?: string
  }
  snapshot: {
    source: "runtime-snapshot" | "bundled-snapshot" | "none"
  }
  family: { source: "snapshot" | "heuristic" | "none" }
  variants: { source: "none" | "registry" | "runtime" | "override" | "heuristic" | "canonical" }
  reasoningEfforts: { source: "none" | "override" | "heuristic" }
  reasoning: { source: "registry" | "runtime" | "runtime-snapshot" | "bundled-snapshot" | "none" }
  supportsThinking: {
    source: "registry" | "runtime" | "override" | "heuristic" | "runtime-snapshot" | "bundled-snapshot" | "none"
  }
  supportsTemperature: { source: "runtime" | "override" | "runtime-snapshot" | "bundled-snapshot" | "none" }
  supportsTopP: { source: "runtime" | "override" | "none" }
  contextWindow: { source: "registry" | "runtime-snapshot" | "bundled-snapshot" | "none" }
  maxOutputTokens: { source: "registry" | "runtime" | "runtime-snapshot" | "bundled-snapshot" | "none" }
  toolCall: { source: "runtime" | "runtime-snapshot" | "bundled-snapshot" | "none" }
  modalities: { source: "runtime" | "runtime-snapshot" | "bundled-snapshot" | "none" }
}

export type ModelCapabilities = {
  requestedModelID: string
  canonicalModelID: string
  family?: string
  variants?: string[]
  reasoningEfforts?: string[]
  reasoning?: boolean
  supportsThinking?: boolean
  supportsTemperature?: boolean
  supportsTopP?: boolean
  contextWindow?: number
  maxOutputTokens?: number
  toolCall?: boolean
  modalities?: {
    input?: string[]
    output?: string[]
  }
  diagnostics: ModelCapabilitiesDiagnostics
}

/**
 * What a harness's live model registry states about one model (senpi: `contextWindow`, `maxTokens`,
 * `reasoning` and the supported thinking levels). When given, it is the first source for these fields;
 * the snapshots are the fallback. The OpenCode path passes none.
 */
export type RegistryModelFacts = {
  contextWindow?: number
  maxOutputTokens?: number
  reasoning?: boolean
  /** Supported thinking levels, without "off"; empty when the model does not reason. */
  thinkingLevels?: readonly string[]
}

export type GetModelCapabilitiesInput = {
  providerID: string
  modelID: string
  registryModel?: RegistryModelFacts
  runtimeModel?: ModelMetadata | Record<string, unknown>
  runtimeSnapshot?: ModelCapabilitiesSnapshot
  bundledSnapshot?: ModelCapabilitiesSnapshot
  providerCache?: ProviderCache
}

export type ModelCapabilityOverride = {
  variants?: string[]
  reasoningEfforts?: string[]
  supportsThinking?: boolean
  supportsTemperature?: boolean
  supportsTopP?: boolean
}
