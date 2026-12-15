import { join } from "node:path"

import { getOpenCodeCacheDir } from "../../../shared"
import type { AvailableModelsInfo, ModelResolutionInfo } from "./model-resolution-types"
import { formatModelWithVariant, getBuiltinVariant } from "./model-resolution-variant"

function formatCapabilityResolutionLabel(mode: string | undefined): string {
  return mode ?? "unknown"
}

export function buildModelResolutionDetails(options: {
  info: ModelResolutionInfo
  available: AvailableModelsInfo
}): string[] {
  const details: string[] = []
  const cacheFile = join(getOpenCodeCacheDir(), "models.json")

  details.push("═══ Available Models (from cache) ═══")
  details.push("")
  if (options.available.cacheExists) {
    details.push(`  Providers in cache: ${options.available.providers.length}`)
    details.push(
      `  Sample: ${options.available.providers.slice(0, 6).join(", ")}${options.available.providers.length > 6 ? "..." : ""}`,
    )
    details.push(`  Total models: ${options.available.modelCount}`)
    details.push(`  Cache: ${cacheFile}`)
    details.push(`  ℹ Runtime: only connected providers used`)
    details.push(`  Refresh: opencode models --refresh`)
  } else {
    details.push("  ⚠ Cache not found. Run 'opencode' to populate.")
  }
  details.push("")

  details.push("═══ Configured Models ═══")
  details.push("")
  details.push("Agents:")
  for (const agent of options.info.agents) {
    const marker = agent.userOverride ? "●" : "○"
    const display = formatModelWithVariant(
      agent.effectiveModel,
      agent.userVariant ?? getBuiltinVariant(agent.requirement),
    )
    details.push(
      `  ${marker} ${agent.name}: ${display} [capabilities: ${formatCapabilityResolutionLabel(agent.capabilityDiagnostics?.resolutionMode)}]`,
    )
  }
  details.push("")
  details.push("Categories:")
  for (const category of options.info.categories) {
    if (category.disabled) {
      details.push(`  - ${category.name}: disabled`)
      continue
    }
    if (category.runtimeError) {
      details.push(`  ✗ ${category.name}: ${category.runtimeError.split("\n")[0]}`)
      continue
    }
    const marker = category.userOverride ? "●" : "○"
    const display = formatModelWithVariant(
      category.effectiveModel,
      category.userVariant ?? (category.userOverride ? undefined : getBuiltinVariant(category.requirement)),
    )
    details.push(
      `  ${marker} ${category.name}: ${display} [capabilities: ${formatCapabilityResolutionLabel(category.capabilityDiagnostics?.resolutionMode)}]`,
    )
  }
  details.push("")
  details.push("● = user override, ○ = provider fallback")

  return details
}
