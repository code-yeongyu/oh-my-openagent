// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` hermes_cli/config_defaults.py
// (DEFAULT_CONFIG, 102 top-level keys, lines 29-2655) +
// hermes_cli/config_schema.py (S6-F01..F10 in
// .omo/plans/omo-opencode-port/research/hermes/06-cli-tui-web-config.md
// section 5; H716 precedence; H717 file locations). The 102-key roster
// below is the measured DEFAULT_CONFIG key set at the census pin; the
// 843 leaf-path count was not re-derived (plan caveat U46), so this
// module pins top-level keys + groups, not leaf schemas.
//
// Tier-C home (HERMES-COMPAT-PLAN.md section 4): every Hermes key lives
// under the single `hermes.*` namespace in the Tier-C `opencode` block;
// mirrorOpencodeBlock exposes it as durable `hermes`, and a feature
// named `hermes` receives it as ctx.config. Host top-level keys
// (model/provider/mcp) are never folded here. Precedence is the kernel
// fold (system > global > explicit > project > options-floor) via
// kernel/config.ts mergePortConfig/collectProtected/flatten - this
// module adds the hermes.* protected candidates the kernel does not yet
// list (integrator-owned PROTECTED_KEYS addition): a project- or
// options-layer value for a candidate is stripped and refused, a
// user-layer value wins last, exactly mirroring kernel semantics.
//
// Print-path masking (S8-S05): maskHermesConfigForDisplay structurally
// redacts credential-shaped keys before any `config show` output, so a
// literal secret can never reach a terminal/log through this surface.

import {
  PROTECTED_KEYS,
  flatten,
  mergeConfigRecords,
  sanitizeConfigValue,
  type LayeredValue,
} from "../kernel/config.ts"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export type HermesConfigGroupId = "F01" | "F02" | "F03" | "F04" | "F05" | "F06" | "F07" | "F08"

export interface HermesConfigKeyEntry {
  /** Hermes top-level key name (in DEFAULT_CONFIG). */
  key: string
  /** Tier-C dotted home: `hermes.<key>`. */
  tiercKey: string
  group: HermesConfigGroupId
  groupName: string
  disposition: string
}

const GROUP_NAMES: Record<HermesConfigGroupId, string> = {
  F01: "model/provider/fallback/auxiliary",
  F02: "agent/tool/context/memory/skills",
  F03: "sessions/worktrees/checkpoints/runtime/files",
  F04: "security/approvals/secrets/network",
  F05: "gateway/messaging/platforms",
  F06: "cron/kanban/MCP/plugins/hooks/LSP",
  F07: "browser/web/media/voice/computer",
  F08: "display/dashboard/desktop/observability/misc",
}

// The 102 Hermes top-level keys in DEFAULT_CONFIG order, grouped per
// Phase-1 section 4 (F01 14 + F02 20 + F03 13 + F04 9 + F05 12 + F06 10
// + F07 10 + F08 14 = 102; verified against the pin by census script).
const KEY_GROUPS: ReadonlyArray<readonly [string, HermesConfigGroupId]> = [
  ["model", "F01"],
  ["providers", "F01"],
  ["fallback_providers", "F01"],
  ["fallback", "F01"],
  ["credential_pool_strategies", "F01"],
  ["toolsets", "F02"],
  ["database", "F03"],
  ["runtime", "F03"],
  ["max_concurrent_sessions", "F03"],
  ["max_live_sessions", "F03"],
  ["session", "F03"],
  ["attachments", "F03"],
  ["agent", "F02"],
  ["terminal", "F02"],
  ["web", "F07"],
  ["browser", "F07"],
  ["worktree_min_free_gb", "F03"],
  ["worktrees", "F03"],
  ["checkpoints", "F03"],
  ["context_file_max_chars", "F02"],
  ["context_file_read_timeout", "F02"],
  ["file_read_max_chars", "F03"],
  ["mcp_discovery_timeout", "F06"],
  ["mcp_single_query_discovery_timeout", "F06"],
  ["mcp", "F06"],
  ["tool_output", "F02"],
  ["tool_loop_guardrails", "F02"],
  ["compression", "F02"],
  ["prompt_caching", "F02"],
  ["openrouter", "F01"],
  ["bedrock", "F01"],
  ["auxiliary", "F01"],
  ["display", "F08"],
  ["webapp", "F07"],
  ["dashboard", "F08"],
  ["privacy", "F04"],
  ["tts", "F07"],
  ["stt", "F07"],
  ["voice", "F07"],
  ["vision", "F07"],
  ["wake_word", "F07"],
  ["human_delay", "F08"],
  ["context", "F02"],
  ["memory", "F02"],
  ["delegation", "F02"],
  ["prefill_messages_file", "F02"],
  ["goals", "F02"],
  ["loops", "F02"],
  ["moa", "F01"],
  ["skills", "F02"],
  ["curator", "F02"],
  ["timezone", "F08"],
  ["slack", "F05"],
  ["discord", "F05"],
  ["whatsapp", "F05"],
  ["telegram", "F05"],
  ["mattermost", "F05"],
  ["matrix", "F05"],
  ["approvals", "F04"],
  ["command_allowlist", "F04"],
  ["quick_commands", "F06"],
  ["platform_hints", "F05"],
  ["plugins", "F06"],
  ["hooks", "F06"],
  ["hooks_auto_accept", "F06"],
  ["personalities", "F02"],
  ["auth", "F04"],
  ["security", "F04"],
  ["cron", "F06"],
  ["kanban", "F06"],
  ["bot_mode", "F05"],
  ["code_execution", "F02"],
  ["tools", "F02"],
  ["logging", "F08"],
  ["model_catalog", "F01"],
  ["model_overrides", "F01"],
  ["models_dev", "F01"],
  ["network", "F04"],
  ["monitoring", "F08"],
  ["hosted_rooms", "F05"],
  ["gateway", "F05"],
  ["streaming", "F05"],
  ["sessions", "F03"],
  ["onboarding", "F08"],
  ["telemetry", "F08"],
  ["doctor", "F08"],
  ["updates", "F08"],
  ["lsp", "F06"],
  ["x_search", "F07"],
  ["vault", "F04"],
  ["secrets", "F04"],
  ["paste_collapse_threshold", "F08"],
  ["paste_collapse_threshold_fallback", "F08"],
  ["paste_collapse_char_threshold", "F08"],
  ["bot_desktop", "F05"],
  ["computer_use", "F07"],
  ["proxy", "F04"],
  ["desktop", "F08"],
  ["nous", "F01"],
  ["vertex", "F01"],
  ["local_runtime", "F03"],
  ["_config_version", "F03"],
]

const GROUP_DISPOSITIONS: Record<HermesConfigGroupId, string> = {
  F01: "New keys; W2 provider resolver consumes. Host model/provider absorb the effective choice only, never written from here.",
  F02: "New keys; budgets/limits layer over host defaults, never replace host hard limits.",
  F03: "New keys; all paths resolve under dataDir or projectDir, never $HOME/.omo.",
  F04: "New keys; platform/provider tokens are secret refs (hermes-secret-store), never literal values. Protected candidates below are user-layer only.",
  F05: "New keys; per-platform blocks under hermes.platforms.* in the plan spelling; the pin's per-platform top-level keys stay top-level here.",
  F06: "New keys; host mcp servers absorb transport, hermes.mcp carries discovery/policy only.",
  F07: "New keys; provider keys are secret refs.",
  F08: "New keys; hermes.telemetry folds onto the existing protected telemetry.enabled / telemetry.posthog.enabled switches (absorbed, no duplicate switch).",
}

export const HERMES_CONFIG_SCHEMA: readonly HermesConfigKeyEntry[] = KEY_GROUPS.map(([key, group]) => ({
  key,
  tiercKey: `hermes.${key}`,
  group,
  groupName: GROUP_NAMES[group],
  disposition: GROUP_DISPOSITIONS[group],
}))

export const HERMES_TOP_LEVEL_KEYS: readonly string[] = KEY_GROUPS.map(([key]) => key)

const KNOWN_KEYS = new Set(HERMES_TOP_LEVEL_KEYS)

/**
 * Protected-key candidates for the kernel PROTECTED_KEYS list
 * (integrator-owned in kernel/config.ts; this module enforces them in
 * its own fold until then). Approval mode and the permanent allowlist
 * are the loosening switches a project layer must never set; the
 * secrets backend choice must never come from a project layer.
 */
export const HERMES_PROTECTED_KEY_CANDIDATES = [
  "hermes.approvals.mode",
  "hermes.approvals.tools",
  "hermes.command_allowlist",
  "hermes.secrets.backend",
] as const

export interface HermesConfigParseResult {
  ok: true
  /** Sanitized hermes block retaining only the 102 known top-level keys. */
  config: Record<string, unknown>
  /** Top-level keys present in the input but not in the 102-key table (forward-compat surface, dropped from config). */
  unknownKeys: string[]
  /** Protected candidates refused from non-user layers (dotted keys, never values). */
  rejectedProtected: string[]
  /** Protected candidates collected from user layers. */
  protectedValues: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Unwraps a raw block in either spelling: the hermes block itself, or a container carrying it under `hermes`. */
export function hermesBlockOf(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) return {}
  if (isRecord(input["hermes"])) return input["hermes"]
  return input
}

// Dotted-path helpers mirroring kernel/config.ts setPath/deletePath
// (those two helpers are not exported; the semantics are the kernel's).
function setPath(obj: Record<string, unknown>, dotted: string, value: unknown): void {
  const parts = dotted.split(".")
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i]!
    if (!isRecord(cur[part])) cur[part] = {}
    cur = cur[part] as Record<string, unknown>
  }
  cur[parts[parts.length - 1]!] = value
}

function deletePath(obj: Record<string, unknown>, dotted: string): void {
  const parts = dotted.split(".")
  let cur: Record<string, unknown> = obj
  for (let i = 0; i < parts.length - 1; i += 1) {
    const next = cur[parts[i]!]
    if (!isRecord(next)) return
    cur = next
  }
  delete cur[parts[parts.length - 1]!]
}

/**
 * Folds layered hermes values with Tier-C protected semantics for the
 * hermes.* candidates: non-user layers (project/options/default) have
 * candidate paths stripped before merging and each stripped key is
 * reported in rejectedProtected; user-layer candidate values apply
 * last (even when a later project layer tried to override them). Layer
 * keys are hermes-relative dotted paths (`approvals.mode`) or full
 * `hermes.approvals.mode`; both spellings normalize to the candidate.
 * Non-candidate keys merge in layer order via the kernel deep merge.
 */
export function foldHermesConfigLayers(layers: readonly LayeredValue[]): {
  block: Record<string, unknown>
  rejectedProtected: string[]
  protectedValues: Record<string, unknown>
} {
  const rejectedProtected: string[] = []
  const protectedValues: Record<string, unknown> = {}
  let block: Record<string, unknown> = {}
  const candidateLocal = HERMES_PROTECTED_KEY_CANDIDATES.map((key) => key.slice("hermes.".length))
  for (const layer of layers) {
    const localKey = layer.key.startsWith("hermes.") ? layer.key.slice("hermes.".length) : layer.key
    const isCandidate = (candidateLocal as readonly string[]).includes(localKey)
    if (isCandidate) {
      if (layer.scope === "user") {
        protectedValues[`hermes.${localKey}`] = sanitizeConfigValue(layer.value)
      } else {
        rejectedProtected.push(`hermes.${localKey}`)
        continue
      }
    }
    const contribution: Record<string, unknown> = {}
    setPath(contribution, localKey, sanitizeConfigValue(layer.value))
    block = mergeConfigRecords(block, contribution)
  }
  for (const [dotted, value] of Object.entries(protectedValues)) {
    setPath(block, dotted.slice("hermes.".length), value)
  }
  return { block, rejectedProtected, protectedValues }
}

/**
 * Pure parse of a raw hermes block (ctx.config spelling or the inner
 * block). Unknown top-level keys are reported and dropped; known keys
 * pass through sanitized (prototype-pollution keys dropped at every
 * level by the kernel sanitizer). With `layers`, the block is first
 * folded with protected enforcement and the folded block is parsed.
 * Never throws; a non-record input parses to an empty config.
 */
export function parseHermesConfig(
  input: unknown,
  opts: { layers?: readonly LayeredValue[] } = {},
): HermesConfigParseResult {
  let rejectedProtected: string[] = []
  let protectedValues: Record<string, unknown> = {}
  let rawBlock: Record<string, unknown>
  if (opts.layers !== undefined) {
    const folded = foldHermesConfigLayers(opts.layers)
    rejectedProtected = folded.rejectedProtected
    protectedValues = folded.protectedValues
    rawBlock = mergeConfigRecords(folded.block, hermesBlockOf(input))
    // Re-apply user protected values last so a raw block cannot override them when layers were supplied.
    for (const [dotted, value] of Object.entries(protectedValues)) {
      setPath(rawBlock, dotted.slice("hermes.".length), value)
    }
  } else {
    rawBlock = hermesBlockOf(input)
  }
  const sanitized = sanitizeConfigValue(rawBlock)
  const source: Record<string, unknown> = isRecord(sanitized) ? sanitized : {}
  const config: Record<string, unknown> = {}
  const unknownKeys: string[] = []
  for (const [key, value] of Object.entries(source)) {
    if (KNOWN_KEYS.has(key)) config[key] = value
    else unknownKeys.push(key)
  }
  unknownKeys.sort()
  return { ok: true, config, unknownKeys, rejectedProtected, protectedValues }
}

/** Group-table lookup for one Hermes top-level key; undefined for unknown keys. */
export function hermesConfigEntryFor(key: string): HermesConfigKeyEntry | undefined {
  return HERMES_CONFIG_SCHEMA.find((entry) => entry.key === key)
}

/** The 102-key table grouped by F01..F08, in table order. */
export function hermesConfigGroups(): Array<{ id: HermesConfigGroupId; name: string; keys: string[]; tiercKeys: string[] }> {
  const groups: Array<{ id: HermesConfigGroupId; name: string; keys: string[]; tiercKeys: string[] }> = []
  for (const id of Object.keys(GROUP_NAMES) as HermesConfigGroupId[]) {
    const entries = HERMES_CONFIG_SCHEMA.filter((entry) => entry.group === id)
    groups.push({
      id,
      name: GROUP_NAMES[id],
      keys: entries.map((entry) => entry.key),
      tiercKeys: entries.map((entry) => entry.tiercKey),
    })
  }
  return groups
}

const MASK_KEY_MARKERS = ["token", "secret", "password", "passwd", "apikey", "api_key", "privatekey", "private_key", "credential", "auth"] as const

function isMaskedKey(key: string): boolean {
  const normalized = key.toLowerCase().replace(/[^a-z0-9]/g, "")
  return MASK_KEY_MARKERS.some((marker) => normalized.includes(marker.replace(/[^a-z0-9]/g, "")))
}

/**
 * Structural print masking (S8-S05): returns a deep copy of the config
 * where scalar values under credential-shaped keys are replaced with
 * `<redacted>` (numeric password coercion handled: any scalar under a
 * masked key redacts). Depth capped at 20, matching the Hermes walker.
 * Pure; never mutates the input; the original values are never copied
 * into the result.
 */
export function maskHermesConfigForDisplay(input: unknown, depth = 0): unknown {
  if (depth > 20) return "<redacted>"
  if (Array.isArray(input)) return input.map((entry) => maskHermesConfigForDisplay(entry, depth + 1))
  if (!isRecord(input)) return input
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (isMaskedKey(key)) {
      out[key] = Array.isArray(value)
        ? value.map(() => "<redacted>")
        : isRecord(value)
          ? maskHermesConfigForDisplay(value, depth + 1)
          : "<redacted>"
      continue
    }
    out[key] = maskHermesConfigForDisplay(value, depth + 1)
  }
  return out
}

export interface HermesConfigSchemaFeatureDeps {
  layers?: readonly LayeredValue[]
}

/**
 * hermes-config-schema microlith (services-only, zero tools this wave).
 * Registered under the feature name `hermes` so the composer hands it
 * the durable `hermes` block as ctx.config (the Tier-C mirror of
 * opencode.hermes). Provides `hermes-config`: the parsed config, the
 * 102-key group table, the protected candidates, and display masking.
 * ctx.configSchema.parse never throws (composer falls back to raw on a
 * throw, which would lose unknown-key reporting).
 */
export function createHermesConfigSchemaFeature(deps: HermesConfigSchemaFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  const parseForContext = (input: unknown): Record<string, unknown> => {
    const parsed = parseHermesConfig(input, deps.layers !== undefined ? { layers: deps.layers } : {})
    return parsed.config
  }
  return defineFeature<Record<string, unknown>>({
    name: "hermes",
    apiVersion: 1,
    provides: ["hermes-config"],
    configSchema: { parse: parseForContext },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const parsed = parseHermesConfig(ctx.config, deps.layers !== undefined ? { layers: deps.layers } : {})
      const service = {
        config: parsed.config,
        get: (key: string) => parsed.config[key],
        has: (key: string) => key in parsed.config,
        unknownKeys: parsed.unknownKeys,
        rejectedProtected: parsed.rejectedProtected,
        protectedValues: parsed.protectedValues,
        schema: HERMES_CONFIG_SCHEMA,
        keys: [...HERMES_TOP_LEVEL_KEYS],
        groups: () => hermesConfigGroups(),
        entryFor: (key: string) => hermesConfigEntryFor(key),
        protectedCandidates: [...HERMES_PROTECTED_KEY_CANDIDATES],
        kernelProtectedKeys: [...PROTECTED_KEYS],
        displayConfig: () => maskHermesConfigForDisplay(parsed.config),
        flatten, // kernel fold helper, re-exported for later waves (same object)
      }
      ctx.services.set("hermes-config", service)
      ctx.services.set("hermes.config", parsed.config)
      ctx.log("hermes-config ready", { keys: Object.keys(parsed.config).length, unknown: parsed.unknownKeys.length })
      return {}
    },
  })
}

// Re-exported kernel fold surface this module builds on, for lead wiring/tests.
export { PROTECTED_KEYS }
export type { LayeredValue }
