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
  EditFile,
  EditOptions,
  EditReceipt,
  EditResult,
  ExplainedLayer,
  ExplainedValue,
  ModelSwap,
  ModelSwaps,
  PolicyCheck,
  PolicyFinding,
  PolicyRule,
  RevertResult,
  RoutingEntry,
} from "./types"

export type ConfigContext = EngineLocation & {
  readonly engineVersion: () => string | undefined
  readonly currentSession: () => string | undefined
  readonly desktopLaunch: () => boolean
}
