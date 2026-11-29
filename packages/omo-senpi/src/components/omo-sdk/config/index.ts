import type { OmoResult } from "../result"
import type { EngineLocation } from "./engine"
import type { ConfigExplanation } from "./explain"
import type { ConfigFiles } from "./files"
import type { ModelSwaps } from "./model-swaps"
import type { CheckOptions, PolicyCheck } from "./policy"
import type { ConfigStatus } from "./status"

export type { ConfigExplanation, ConfigScope, ExplainedLayer, ExplainedValue } from "./explain"
export type { ConfigFiles } from "./files"
export type { ModelSwap, ModelSwaps } from "./model-swaps"
export type { CheckOptions, ConfigEdit, PolicyCheck } from "./policy"
export type { PolicyFinding, PolicyRule } from "./policy-rules"
export type { ConfigStatus, RoutingEntry } from "./status"

export type ConfigPorts = {
  /** The installed engine's version; by default read from the engine package this process resolves. */
  readonly engineVersion?: () => string | undefined
  /** The calling session's record path or id; by default `PI_SESSION_FILE`, else `PI_SESSION_ID`. */
  readonly currentSession?: () => string | undefined
  /** The config core's file reads; absent, this process's file system. */
  readonly configFiles?: ConfigFiles
}

export type ConfigContext = EngineLocation & {
  readonly engineVersion: () => string | undefined
  readonly currentSession: () => string | undefined
}

/**
 * Reads of the configuration under the security ruling: no key name, path, value, parse text or file path from a
 * config file reaches the caller, except an allowlisted routing key's or typed engine setting's path, its
 * shape-checked value and its scope (`user`, `project`, `global`). A thrown error answers a fixed refusal.
 */
export type ConfigApi = {
  readonly status: () => Promise<OmoResult<ConfigStatus>>
  /** The effective value of one allowlisted key and each layer's value by scope; engine keys take the prefix `engine:`. */
  readonly explain: (options: { readonly path: string }) => Promise<OmoResult<ConfigExplanation>>
  /** Policy findings for the files, or for the files as `edits` would leave them; nothing is written. */
  readonly check: (options?: CheckOptions) => Promise<OmoResult<PolicyCheck>>
  /** The model swaps a session record shows; the calling session's when `session` (a path or id) is omitted. */
  readonly modelSwaps: (options?: { readonly session?: string }) => Promise<OmoResult<ModelSwaps>>
}
