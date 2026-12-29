import type { OhMyOpenCodeConfig } from "../../../config"
import type { ModelCapabilitiesDiagnostics } from "../../../shared/model-capabilities"
import type { ModelRequirement } from "../../../shared/model-requirements"

export interface AgentResolutionInfo {
  name: string
  requirement: ModelRequirement
  userOverride?: string
  userVariant?: string
  effectiveModel: string
  effectiveResolution: string
  capabilityDiagnostics?: ModelCapabilitiesDiagnostics
}

export interface CategoryResolutionInfo extends AgentResolutionInfo {
  disabled?: boolean
  runtimeError?: string
}

export interface ModelResolutionInfo {
  agents: AgentResolutionInfo[]
  categories: CategoryResolutionInfo[]
}

export type OmoConfig = Pick<OhMyOpenCodeConfig, "agents" | "categories">

export interface AvailableModelsInfo {
  providers: string[]
  modelCount: number
  cacheExists: boolean
}
