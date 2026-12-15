// The config namespace's types, alone so a published type can name them without its implementation (omo-ai/sdk,
// #15641).
import type { OmoConfigDiagnosticKind, OmoConfigSourceScope } from "@oh-my-opencode/omo-config-core/report-kinds"
import type { OmoResult } from "../result"

/** An entry as `lstat` sees it, without following a final symlink; device and inode as decimal strings. */
export type ConfigFileEntry = {
  readonly kind: "file" | "directory" | "symlink" | "other"
  readonly mode: number
  readonly dev: string
  readonly ino: string
}

/**
 * The config file-system port: every read the config core makes of an omo config
 * file, an engine settings file or a session record goes through it, so the parity fakes observe each one. It is the
 * omo-config-core loader's read file system, with the two stat answers the engine and session lookups need; as in the
 * loader, a port without `lstatSync` answers no link, directory or file, and one without `realpathSync` no real path.
 * That answer is safe only because a caller-supplied port is the caller's own file system: the production port
 * (`NODE_CONFIG_FILES`) supplies every stat, so the fallback never applies to a real read.
 * Its write side is what `config.edit` and `config.revert` use: an `lstat` entry, an exclusive create that is synced
 * before it returns, a rename, a removal, the directory sync that makes either survive a crash, and the engine's
 * settings lock. Those two calls take only a port with every member, stats included, so a missing one never skips a
 * symlink or inode refusal: they answer internal_error before any read or write.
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
  readonly entry?: (path: string) => ConfigFileEntry | undefined
  readonly readBytes?: (path: string) => Uint8Array
  /** Creates `path` and its missing parents; `mode` applies to the directories it creates. */
  readonly makeDirectory?: (path: string, mode?: number) => void
  readonly setMode?: (path: string, mode: number) => void
  /** Makes `path` readable and writable by its owner only: an exact DACL on Windows, 0700/0600 elsewhere; throws when it cannot. */
  readonly secure?: (path: string, kind: "dir" | "file") => Promise<void>
  /** Creates `path`, refusing one that exists, writes `content`, sets `mode` when given and syncs the file. */
  readonly createDurably?: (path: string, content: string | Uint8Array, mode?: number) => void
  readonly rename?: (from: string, to: string) => void
  readonly remove?: (path: string, options?: { readonly force?: boolean }) => void
  readonly syncDirectory?: (directory: string) => void
  /** Takes the engine's lock on a settings file; the answer releases it. */
  readonly lockSettings?: (path: string) => Promise<() => Promise<void>>
}

export type ConfigPorts = {
  /** The installed engine's version; by default read from the engine package this process resolves. */
  readonly engineVersion?: () => string | undefined
  /** The calling session's record path or id; by default `PI_SESSION_FILE`, else `PI_SESSION_ID`. */
  readonly currentSession?: () => string | undefined
  /** Whether the desktop app launched this engine, whose global engine settings are then the app's own store. */
  readonly desktopLaunch?: () => boolean
  /** The config core's file reads and `config.edit`'s and `config.revert`'s writes; absent, this process's file system. */
  readonly fileSystem?: ConfigFiles
}

/** The engine's fallback revert policies (`retry.fallbackRevertPolicy`). */
export type FallbackRevertPolicy = "turn" | "cooldown-expiry" | "never"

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
  // Retired with the deep-low lane (#16620): never emitted, still accepted in an `acknowledge` list.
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
  /**
   * Writes allowlisted keys to one omo or engine settings file the SDK resolves, never auth or key files: refused
   * before any write unless the path, value, edited file and policy check all pass; otherwise a backup beside the file,
   * an atomic write that keeps comments and untouched keys, and a receipt for `revert`.
   */
  readonly edit: (options: EditOptions) => Promise<OmoResult<EditResult>>
  /** Restores the file an edit's receipt names from its backup, only while the file is still as the edit left it. */
  readonly revert: (options: { readonly receipt: EditReceipt }) => Promise<OmoResult<RevertResult>>
}

/** The one file a `config.edit` call writes, by name; never a path. */
export type EditFile = "omo_user" | "omo_project" | "engine_global" | "engine_project"

export type EditOptions = {
  readonly file: EditFile
  /** Allowlisted paths: `categories.<name>.<key>` / `agents.<name>.<key>` for an omo file, `engine:<key>` for an engine file. */
  readonly edits: readonly { readonly path: string; readonly value: unknown }[]
  /** Block rules the caller has confirmed with the user; any other block finding refuses the edit. */
  readonly acknowledge?: readonly PolicyRule[]
}

/** What an edit did, by digest and allowlisted path; it names no file path. Pass it back to `config.revert`. */
export type EditReceipt = {
  readonly id: string
  readonly file: EditFile
  readonly before_sha256: string
  readonly after_sha256: string
  readonly changed_paths: readonly string[]
  readonly findings: readonly PolicyFinding[]
  /** Whether the edit created the file; a revert then removes it. */
  readonly created: boolean
}

export type EditResult = { readonly receipt: EditReceipt }

export type RevertResult = { readonly reverted: true; readonly sha256: string }
