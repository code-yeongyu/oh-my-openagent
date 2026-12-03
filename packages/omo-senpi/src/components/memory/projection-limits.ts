import type { OmoMemorySettings } from "@oh-my-opencode/omo-config-core"
import type { ExternalProjectionLimits } from "@oh-my-opencode/memory-core"

export type MemoryProjectionLimits = ExternalProjectionLimits & { readonly optionalSystemMaxBytes?: number }

export function projectionLimits(settings: OmoMemorySettings, identity: string): MemoryProjectionLimits {
  const projection = { ...settings.projection, ...settings.agents[identity]?.projection }
  return {
    maxEntriesPerDirectory: projection.max_entries_per_directory,
    maxBytes: projection.max_bytes,
    ...(projection.optional_system_max_bytes ? { optionalSystemMaxBytes: projection.optional_system_max_bytes } : {}),
  }
}
