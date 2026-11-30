// The config namespace's types, alone so a published type can name them without its implementation (omo-ai/sdk,
// #15641).
import type { OmoConfigDiagnosticKind, OmoConfigSourceScope } from "@oh-my-opencode/omo-config-core/report-kinds"
import type { OmoResult } from "../result"

/**
 * The config file-system port: every read the config core makes of an omo config
 * file, an engine settings file or a session record goes through it, so the parity fakes observe each one. It is the
 * omo-config-core loader's read file system, with the two stat answers the engine and session lookups need; as in the
 * loader, a port without `lstatSync` answers no link, directory or file, and one without `realpathSync` no real path.
 */
export type ConfigFiles = {
  readonly existsSync: (path: string) => boolean
  readonly readFileSync: (path: string, encoding: "utf-8") => string
  readonly lstatSync?: (path: string) => {
    readonly isSymbolicLink: () => boolean
    readonly isDirectory: () => boolean
    readonly isFile: () => boolean
  }
  readonly realpathSync?: (path: string) => string
}

export type ConfigPorts = {
  /** The installed engine's version; by default read from the engine package this process resolves. */
  readonly engineVersion?: () => string | undefined
  /** The calling session's record path or id; by default `PI_SESSION_FILE`, else `PI_SESSION_ID`. */
  readonly currentSession?: () => string | undefined
  /** The config core's file reads (`config.status`, `explain`, `check`, `modelSwaps`); absent, this process's file system. */
  readonly fileSystem?: ConfigFiles
}

/** The engine's fallback revert policies (`retry.fallbackRevertPolicy`). */
export type FallbackRevertPolicy = "cooldown-expiry" | "never"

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
    readonly fallbackRevertPolicy: FallbackRevertPolicy
    /** Keyed by model id; inside the SDK every chain, before the status answer gates the ids. */
    readonly fallbackChains: Readonly<Record<string, readonly string[]>>
  }
  readonly readAtEngineVersion: string
}

/** A category's or agent's model chain; a rung whose id fails the model-id shape is dropped and marks the entry. */
export type RoutingEntry = {
  readonly name: string
  readonly source: "user" | "builtin"
  readonly chain: readonly string[]
  readonly value_withheld?: true
}

/**
 * The configuration as the SDK reports it: each file by its scope, with whether it exists and loaded, and the load's
 * diagnostics by kind and count; the routing of every category and agent the SDK may name; and the typed engine
 * settings. A file's path and a diagnostic's text stay with the doctor report a person reads, which renders the
 * same core's result in full.
 */
export type ConfigStatus = {
  readonly files: readonly {
    readonly scope: OmoConfigSourceScope
    readonly exists: boolean
    readonly loaded: boolean
  }[]
  readonly diagnostics: readonly { readonly kind: OmoConfigDiagnosticKind; readonly count: number }[]
  /** Builtin categories and agents only: a name a config file defines is a key name from that file. */
  readonly routing: { readonly categories: readonly RoutingEntry[]; readonly agents: readonly RoutingEntry[] }
  /** The effective engine settings; a fallback chain keyed or filled by an id that fails the model-id shape is left out. */
  readonly engine: EngineView
}

export type ConfigScope = "user" | "project" | "global"

/** A value as the SDK shows it: unset, the value, or `value_withheld` when it lacks the shape its key promises. */
export type ExplainedValue =
  | { readonly set: false }
  | { readonly set: true; readonly value: unknown }
  | { readonly set: true; readonly value_withheld: true }

export type ExplainedLayer = ExplainedValue & { readonly scope: ConfigScope }

export type ConfigExplanation = ExplainedValue & {
  readonly path: string
  readonly source: ConfigScope | "default" | "unset"
  /** The engine's default for an `engine:` key, when it has one. */
  readonly default?: unknown
  /** Each existing file's value for the key by scope, lowest precedence first. */
  readonly layers: readonly ExplainedLayer[]
}

export type ConfigEdit = {
  /** An allowlisted key: a dotted routing key or its segments, or an `engine:` key; a `value` of undefined removes it. */
  readonly path: string | readonly string[]
  readonly value: unknown
  /** The layer the edit lands in; `user` (the default) is the engine's global file for an `engine:` key. */
  readonly scope?: "user" | "project"
}

export type CheckOptions = {
  readonly edits?: readonly ConfigEdit[]
  /** A session record path or id for the fallback rules; the calling session's when omitted. */
  readonly session?: string
}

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

/** A finding names only allowlisted paths and shape-gated model ids; its text is otherwise fixed. */
export type PolicyFinding = {
  readonly rule: PolicyRule
  readonly severity: "block" | "warn"
  readonly path: string
  readonly message: string
  readonly next_action: string
  readonly details?: Readonly<Record<string, unknown>>
}

export type PolicyCheck = { readonly findings: readonly PolicyFinding[] }

/** A model swap; a model id that is missing or fails the SDK's model-id shape is `null`. */
export type ModelSwap = {
  readonly time: string | null
  readonly reason: "fallback" | "fallback-revert"
  readonly from: string | null
  readonly to: string | null
}

export type ModelSwaps = {
  /** The first `model_change` with no reason, else the first assistant turn's model. */
  readonly launchModel: string | null
  readonly currentModel: string | null
  readonly swaps: readonly ModelSwap[]
  readonly turnsPerModel: Readonly<Record<string, number>>
  /** The last model change was a fallback that has not been reverted. */
  readonly fallbackWindowOpen: boolean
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
