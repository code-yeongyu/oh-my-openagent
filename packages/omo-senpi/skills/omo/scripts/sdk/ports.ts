// The shapes the helpers need from the shipped omo SDK's config API. The shipped bundle carries no type declarations,
// so the helpers depend on these ports; `src/components/omo-sdk/skill-port.conformance.test.ts` holds the SDK's own
// type assignable to them.

export type OmoError = {
  readonly code: string
  readonly message: string
  readonly next_action: string
  readonly details?: Readonly<Record<string, unknown>>
}

/** Every SDK call answers one of these; nothing throws at the caller. */
export type OmoResult<Value> =
  { readonly kind: "ok"; readonly value: Value } | { readonly kind: "error"; readonly error: OmoError }

export type PolicyRule =
  | "quota_swap"
  | "curated_agent_model"
  | "deep_low_changed"
  | "deep_family"
  | "unspecified_openai"
  | "bulk_routing_rewrite"
  | "speculative_compaction"
  | "compaction_off_still_summarizes"
  | "speculative_fraction_no_effect"
  | "engine_fallback"

/** One rule an edit, or the files as they are, trips. A `block` stops the write until the user accepts it. */
export type PolicyFinding = {
  readonly rule: PolicyRule
  readonly severity: "block" | "warn"
  readonly path: string
  readonly message: string
  readonly next_action: string
  readonly details?: Readonly<Record<string, unknown>>
}

export type PolicyCheck = { readonly findings: readonly PolicyFinding[] }

/** The four files an edit can target, by name; the SDK resolves the file, a caller never names a path. */
export type EditFile = "omo_user" | "omo_project" | "engine_global" | "engine_project"

/**
 * An allowlisted path (`categories.<name>.<key>`, `agents.<name>.<key>`, `engine:<key>`) and its value. `check` reads
 * `value: undefined` as removing the key; `edit` refuses it with `invalid_value`.
 */
export type ConfigEdit = { readonly path: string; readonly value: unknown }

export type CheckEdit = ConfigEdit & { readonly scope: "user" | "project" }

/** What an edit did, by digest and allowlisted path. Hand it to the user; `revert` takes it back unchanged. */
export type EditReceipt = {
  readonly id: string
  readonly file: EditFile
  readonly before_sha256: string
  readonly after_sha256: string
  readonly changed_paths: readonly string[]
  readonly findings: readonly PolicyFinding[]
  readonly created: boolean
}

export type ConfigScope = "user" | "project" | "global"

export type ExplainedValue =
  | { readonly set: false }
  | { readonly set: true; readonly value: unknown }
  | { readonly set: true; readonly value_withheld: true }

export type ConfigExplanation = ExplainedValue & {
  readonly path: string
  readonly source: ConfigScope | "default" | "unset"
  readonly default?: unknown
  readonly layers: readonly (ExplainedValue & { readonly scope: ConfigScope })[]
}

export type RoutingEntry = {
  readonly name: string
  readonly source: "user" | "builtin"
  readonly chain: readonly string[]
  readonly value_withheld?: true
}

export type EngineView = {
  readonly compaction: {
    readonly enabled: boolean
    readonly speculativeEnabled: boolean
    readonly speculativeFraction: number
    readonly speculativeCooldownMs: number
    readonly idleCompactionEnabled: boolean
    readonly reserveTokens: number
    readonly keepRecentTokens: number
  }
  readonly retry: {
    readonly modelFallback: boolean
    readonly fallbackRevertPolicy: "cooldown-expiry" | "never"
    readonly fallbackChains: Readonly<Record<string, readonly string[]>>
  }
  readonly readAtEngineVersion: string
}

export type ConfigStatus = {
  readonly files: readonly { readonly scope: ConfigScope; readonly exists: boolean; readonly loaded: boolean }[]
  readonly diagnostics: readonly { readonly kind: string; readonly count: number }[]
  readonly routing: { readonly categories: readonly RoutingEntry[]; readonly agents: readonly RoutingEntry[] }
  readonly engine: EngineView
}

export type ModelSwap = {
  readonly time: string | null
  readonly reason: "fallback" | "fallback-revert"
  readonly from: string | null
  readonly to: string | null
}

export type ModelSwaps = {
  readonly launchModel: string | null
  readonly currentModel: string | null
  readonly swaps: readonly ModelSwap[]
  readonly turnsPerModel: Readonly<Record<string, number>>
  readonly fallbackWindowOpen: boolean
}

export type ConfigPort = {
  status(): Promise<OmoResult<ConfigStatus>>
  explain(options: { readonly path: string }): Promise<OmoResult<ConfigExplanation>>
  check(options?: { readonly edits?: readonly CheckEdit[]; readonly session?: string }): Promise<OmoResult<PolicyCheck>>
  modelSwaps(options?: { readonly session?: string }): Promise<OmoResult<ModelSwaps>>
  edit(options: {
    readonly file: EditFile
    readonly edits: readonly ConfigEdit[]
    readonly acknowledge?: readonly PolicyRule[]
  }): Promise<OmoResult<{ readonly receipt: EditReceipt }>>
  revert(options: {
    readonly receipt: EditReceipt
  }): Promise<OmoResult<{ readonly reverted: true; readonly sha256: string }>>
}

export type OmoSdkPort = { readonly config: ConfigPort }
