import type { ModelCapabilities, RegistryModelFacts } from "./types"

/**
 * Registry facts are the first capability source (#16248): each field the registry states replaces what
 * the snapshots, runtime metadata or heuristics resolved, and its diagnostics source becomes "registry".
 * Fields the registry leaves out keep their fallback answer.
 */
export function applyRegistryModelFacts(
  capabilities: ModelCapabilities,
  facts: RegistryModelFacts | undefined,
): ModelCapabilities {
  if (facts === undefined) return capabilities
  const { diagnostics } = capabilities
  const next = { ...capabilities, diagnostics: { ...diagnostics } }
  let applied = false
  if (facts.contextWindow !== undefined) {
    next.contextWindow = facts.contextWindow
    next.diagnostics.contextWindow = { source: "registry" }
    applied = true
  }
  if (facts.maxOutputTokens !== undefined) {
    next.maxOutputTokens = facts.maxOutputTokens
    next.diagnostics.maxOutputTokens = { source: "registry" }
    applied = true
  }
  if (facts.reasoning !== undefined) {
    next.reasoning = facts.reasoning
    next.supportsThinking = facts.reasoning
    next.diagnostics.reasoning = { source: "registry" }
    next.diagnostics.supportsThinking = { source: "registry" }
    applied = true
  }
  if (facts.thinkingLevels !== undefined) {
    // An empty list is the registry saying the model has no thinking levels; a fallback must not add some.
    next.variants = facts.thinkingLevels.length > 0 ? [...facts.thinkingLevels] : undefined
    next.diagnostics.variants = { source: "registry" }
    applied = true
  }
  if (applied) next.diagnostics.resolutionMode = "registry-backed"
  return next
}
