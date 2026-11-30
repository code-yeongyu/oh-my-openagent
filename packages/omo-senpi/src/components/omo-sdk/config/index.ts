import type { EngineLocation } from "./engine"

export type {
  CheckOptions,
  ConfigApi,
  ConfigEdit,
  ConfigExplanation,
  ConfigFiles,
  ConfigPorts,
  ConfigScope,
  ConfigStatus,
  ExplainedLayer,
  ExplainedValue,
  ModelSwap,
  ModelSwaps,
  PolicyCheck,
  PolicyFinding,
  PolicyRule,
  RoutingEntry,
} from "./types"

export type ConfigContext = EngineLocation & {
  readonly engineVersion: () => string | undefined
  readonly currentSession: () => string | undefined
}
