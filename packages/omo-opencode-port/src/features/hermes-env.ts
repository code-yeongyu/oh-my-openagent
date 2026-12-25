// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` hermes_cli/config_defaults_env.py + env
// greps over the repo (763 `HERMES_*` names repo-wide, 752-name recount;
// S6 rows H723-H726 in .omo/plans/omo-opencode-port/research/hermes/
// 06-cli-tui-web-config.md section 5, E01-E04), child-env scrubbing +
// passthrough allowlist (S8-S08/S09 in 08-licenses-tests-security.md
// section 8: tools/code_execution_env.py,
// terminal_backends/local_env_policy.py, terminal_backends/env_passthrough.py).
//
// Phase-1 disposition rule (HERMES-COMPAT-PLAN.md section 4, env rule):
// the 763-name universe is classified by prefix/suffix RULES, never a
// 763-row literal table, so the 763-vs-752 counting dispute cannot strand
// a variable. Five classes:
//   honored-secret-ref           secret-bearing names: the NAME may be
//                                referenced by an `env:` config ref, the
//                                VALUE is resolved only inside the process
//                                (hermes-secret-store.ts) and is scrubbed
//                                from every subprocess environment.
//   honored-config               recognized functional names mapped to a
//                                `hermes.*` config key (env > config >
//                                default), forwarded to subprocesses only
//                                when the caller passes an explicit
//                                allowlist naming them.
//   honored-flag                 test/dev/disable/skip flags: honored
//                                only inside the test harness; in
//                                production they classify here but are
//                                ignored and scrubbed (one diagnostic).
//   scrubbed-from-subprocess-env home/profile selectors and bridged-env
//                                markers: honored internally (the profile
//                                resolver remaps HERMES_HOME/HERMES_PROFILE
//                                and can never move canonicalAgentDir or
//                                escape dataDir) but NEVER forwarded to a
//                                subprocess, where they could redirect a
//                                child at another home/profile.
//   ignored                      unknown / long-tail names: ignored,
//                                counted in a startup diagnostic by the
//                                caller, and never passed through to a
//                                subprocess environment.
//
// Scrub discipline (S8-S08 shape): the secret-substring block runs FIRST,
// then the HERMES_ allowlist; a blocklisted (secret/scrubbed) name can
// never be re-allowed by an allowlist (S8-S09). Non-HERMES_* names are
// not this module's business and pass through untouched, except when the
// caller opts into generic provider-token scrubbing.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export const HERMES_ENV_CLASSES = [
  "honored-secret-ref",
  "honored-config",
  "honored-flag",
  "scrubbed-from-subprocess-env",
  "ignored",
] as const

export type HermesEnvClass = (typeof HERMES_ENV_CLASSES)[number]

export interface HermesEnvClassification {
  name: string
  class: HermesEnvClass
  /** Dotted Tier-C key this name maps to, when it maps to one. */
  configKey?: string
  /** Rule that decided the class, for diagnostics/audit text. */
  rule: string
}

export interface ScrubHermesEnvOptions {
  /** Exact names (and nothing else) kept among honored-config HERMES_* names. Absent = keep honored-config names. Secret/scrubbed names are never kept, allowlisted or not. */
  allowlist?: readonly string[]
  /** True only inside the Phase-3 test harness: honored-flag names are kept. */
  testHarness?: boolean
  /** Also drop generic provider-token-shaped non-HERMES_* names (e.g. OPENAI_API_KEY). Default false: this module owns the HERMES_* namespace. */
  scrubGenericProviderTokens?: boolean
  /** Extra exact names to scrub regardless of class (still never overrides the secret block). */
  extraScrub?: readonly string[]
}

export interface ScrubHermesEnvResult {
  env: Record<string, string>
  /** Names removed, sorted. Names only: values are never copied here. */
  removed: string[]
  /** HERMES_* names kept, sorted. Names only. */
  keptHermes: string[]
  /** Counts by class over the input HERMES_* names (startup diagnostic). */
  counts: Record<HermesEnvClass, number>
}

const SECRET_SUFFIXES = [
  "_API_KEY",
  "_APIKEY",
  "_TOKEN",
  "_SECRET",
  "_PASSWORD",
  "_PASSWD",
  "_PASS",
  "_PRIVATE_KEY",
  "_ACCESS_KEY",
  "_CREDENTIAL",
  "_CREDENTIALS",
  "_AUTH_TOKEN",
  "_WEBHOOK",
  "_DSN",
] as const

const SECRET_SEGMENTS = ["_TOKEN_", "_SECRET_", "_PASSWORD_", "_API_KEY_", "_WEBHOOK_"] as const

/** Explicit exact-name exceptions, checked before every rule. */
export const HERMES_ENV_EXCEPTIONS: Readonly<Record<string, HermesEnvClass>> = {
  // Home/profile selectors (S6-E03): remapped onto the profile resolver,
  // scrubbed from subprocesses so a child cannot be redirected.
  HERMES_HOME: "scrubbed-from-subprocess-env",
  HERMES_PROFILE: "scrubbed-from-subprocess-env",
  HERMES_CONFIG: "scrubbed-from-subprocess-env",
  HERMES_ENV: "scrubbed-from-subprocess-env",
  // The secret-source helper key (S8-S03): passed only to the configured
  // helper invocation, never to a general subprocess.
  HERMES_SECRET_KEY: "honored-secret-ref",
  // Bridged YAML->env markers (S8-S10): ownership digests, never forwarded.
  HERMES_BRIDGED_SHA256: "scrubbed-from-subprocess-env",
}

const HOME_SELECTOR_SEGMENTS = ["_HOME", "_HOME_", "_PROFILE", "_PROFILE_"] as const

const FLAG_PREFIXES = ["HERMES_TEST_", "HERMES_DEV_", "HERMES_DISABLE_", "HERMES_SKIP_"] as const

/**
 * Recognized functional prefixes (S6-E01..E04 domains). A non-secret,
 * non-selector, non-flag name under one of these prefixes maps to its
 * `hermes.*` key. The broad HERMES_ prefix alone is deliberately NOT an
 * allowlist (S8-S08: broad-prefix passthrough leaked the webhook class).
 */
export const HERMES_ENV_CONFIG_PREFIXES = [
  "HERMES_TUI_",
  "HERMES_DESKTOP_",
  "HERMES_DASHBOARD_",
  "HERMES_WEB_",
  "HERMES_GATEWAY_",
  "HERMES_SESSION_",
  "HERMES_KANBAN_",
  "HERMES_CRON_",
  "HERMES_UPDATE_",
  "HERMES_AGENT_",
  "HERMES_RPC_",
  "HERMES_MODEL_",
  "HERMES_PROVIDER_",
  "HERMES_MEMORY_",
  "HERMES_SKILL_",
  "HERMES_BROWSER_",
  "HERMES_VOICE_",
  "HERMES_TELEGRAM_",
  "HERMES_DISCORD_",
  "HERMES_CODEX_",
  "HERMES_MEDIA_",
  "HERMES_STREAM_",
  "HERMES_LOG_",
  "HERMES_TELEMETRY_",
] as const

const HERMES_NAME_RE = /^HERMES_[A-Z0-9_]+$/

function isSecretBearingName(name: string): string | undefined {
  for (const suffix of SECRET_SUFFIXES) {
    if (name.endsWith(suffix)) return `secret-suffix:${suffix}`
  }
  for (const segment of SECRET_SEGMENTS) {
    if (name.includes(segment)) return `secret-segment:${segment}`
  }
  if (name.endsWith("_AUTH")) return "secret-suffix:_AUTH"
  if (name.includes("_PRIVATE_")) return "secret-segment:_PRIVATE_"
  return undefined
}

function isGenericProviderTokenName(name: string): boolean {
  return isSecretBearingName(name) !== undefined
}

/**
 * Maps an honored-config HERMES_* name to its Tier-C dotted key:
 * HERMES_TUI_FOO_BAR -> hermes.tui_foo_bar. Pure; undefined for names
 * that do not classify as honored-config.
 */
export function hermesEnvConfigKey(name: string): string | undefined {
  const classified = classifyHermesEnvName(name)
  if (classified.class !== "honored-config") return undefined
  return `hermes.${name.slice("HERMES_".length).toLowerCase()}`
}

/**
 * Classifies one environment variable name by the Phase-1 five-class
 * rule. Rule order (first match wins):
 *   1. exact-name exception table (home/profile selectors, secret-key,
 *      bridged markers)
 *   2. bridged-env marker prefix HERMES_BRIDGED_ -> scrubbed
 *   3. secret-bearing suffix/segment -> honored-secret-ref
 *   4. home/profile selector segment -> scrubbed-from-subprocess-env
 *   5. test/dev/disable/skip flag prefix -> honored-flag
 *   6. recognized functional prefix -> honored-config
 *   7. anything else (including non-HERMES_* names) -> ignored
 * Names must be canonical upper-case HERMES_* to classify above ignored;
 * a lower-case or malformed name is ignored, never silently honored.
 */
export function classifyHermesEnvName(name: string): HermesEnvClassification {
  if (typeof name !== "string" || !HERMES_NAME_RE.test(name)) {
    return { name: String(name ?? ""), class: "ignored", rule: "not-a-hermes-name" }
  }
  const exception = HERMES_ENV_EXCEPTIONS[name]
  if (exception !== undefined) {
    return { name, class: exception, rule: "exception-table" }
  }
  if (name.startsWith("HERMES_BRIDGED_")) {
    return { name, class: "scrubbed-from-subprocess-env", rule: "bridged-marker-prefix" }
  }
  const secretRule = isSecretBearingName(name)
  if (secretRule !== undefined) {
    return { name, class: "honored-secret-ref", rule: secretRule }
  }
  for (const segment of HOME_SELECTOR_SEGMENTS) {
    if (name.includes(segment) || name.endsWith(segment)) {
      return { name, class: "scrubbed-from-subprocess-env", rule: `home-selector:${segment}` }
    }
  }
  for (const prefix of FLAG_PREFIXES) {
    if (name.startsWith(prefix)) {
      return { name, class: "honored-flag", rule: `flag-prefix:${prefix}` }
    }
  }
  if (name === "HERMES_DEBUG" || name.startsWith("HERMES_DEBUG_")) {
    return { name, class: "honored-flag", rule: "flag-prefix:HERMES_DEBUG" }
  }
  for (const prefix of HERMES_ENV_CONFIG_PREFIXES) {
    if (name.startsWith(prefix)) {
      return {
        name,
        class: "honored-config",
        configKey: hermesEnvConfigKeyUnchecked(name),
        rule: `config-prefix:${prefix}`,
      }
    }
  }
  return { name, class: "ignored", rule: "unknown-long-tail" }
}

function hermesEnvConfigKeyUnchecked(name: string): string {
  return `hermes.${name.slice("HERMES_".length).toLowerCase()}`
}

/**
 * Whether a name is honored in the current context. Secret-ref and
 * config classes are always honored (internally); flags only inside the
 * test harness; scrubbed selectors are honored internally by the
 * profile resolver (see scrubHermesEnv for the subprocess side);
 * unknown names are never honored.
 */
export function isHermesEnvHonored(name: string, opts: { testHarness?: boolean } = {}): boolean {
  const classified = classifyHermesEnvName(name)
  switch (classified.class) {
    case "honored-secret-ref":
    case "honored-config":
    case "scrubbed-from-subprocess-env":
      return true
    case "honored-flag":
      return opts.testHarness === true
    case "ignored":
      return false
  }
}

function emptyCounts(): Record<HermesEnvClass, number> {
  return {
    "honored-secret-ref": 0,
    "honored-config": 0,
    "honored-flag": 0,
    "scrubbed-from-subprocess-env": 0,
    ignored: 0,
  }
}

/**
 * Builds the environment for a subprocess: secret-class and
 * scrubbed-class HERMES_* names are always removed, unknown HERMES_*
 * names are never forwarded, flags are removed outside the test
 * harness, and honored-config names are kept only when no allowlist is
 * given or when the allowlist names them (an allowlist can never
 * re-admit a secret/scrubbed name). Non-scalar values (undefined) are
 * dropped. The input env is never mutated; removed/kept carry names
 * only, never values.
 */
export function scrubHermesEnv(
  env: Record<string, string | undefined>,
  opts: ScrubHermesEnvOptions = {},
): ScrubHermesEnvResult {
  const allowlist = opts.allowlist !== undefined ? new Set(opts.allowlist) : undefined
  const extraScrub = new Set(opts.extraScrub ?? [])
  const counts = emptyCounts()
  const out: Record<string, string> = {}
  const removed: string[] = []
  const keptHermes: string[] = []
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (!name.startsWith("HERMES_")) {
      if (opts.scrubGenericProviderTokens === true && isGenericProviderTokenName(name)) {
        removed.push(name)
        continue
      }
      out[name] = value
      continue
    }
    const classified = classifyHermesEnvName(name)
    counts[classified.class] += 1
    let keep = false
    if (!extraScrub.has(name)) {
      if (classified.class === "honored-config") {
        keep = allowlist === undefined || allowlist.has(name)
      } else if (classified.class === "honored-flag") {
        keep = opts.testHarness === true && (allowlist === undefined || allowlist.has(name))
      }
    }
    if (keep) {
      out[name] = value
      keptHermes.push(name)
    } else {
      removed.push(name)
    }
  }
  removed.sort()
  keptHermes.sort()
  return { env: out, removed, keptHermes, counts }
}

export interface HermesEnvFeatureDeps {
  /** Exact honored-config names forwarded when a caller builds a child env without its own allowlist. */
  subprocessAllowlist?: readonly string[]
  /** True only in the test harness (honored-flag names pass the scrub). */
  testHarness?: boolean
  env?: Record<string, string | undefined>
}

export function parseHermesEnvConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

/**
 * hermes-env microlith (services-only, zero tools this wave). Provides
 * `hermes-env`: the classifier, the honored-config key mapper, and the
 * subprocess env scrubber for later waves (execute_code/terminal
 * backends consume scrubHermesEnv so the rules cannot drift).
 */
export function createHermesEnvFeature(deps: HermesEnvFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-env",
    apiVersion: 1,
    provides: ["hermes-env"],
    configSchema: { parse: parseHermesEnvConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        classify: (name: string) => classifyHermesEnvName(name),
        isHonored: (name: string, opts?: { testHarness?: boolean }) =>
          isHermesEnvHonored(name, opts ?? { testHarness: deps.testHarness === true }),
        configKey: (name: string) => hermesEnvConfigKey(name),
        scrub: (env: Record<string, string | undefined>, opts: ScrubHermesEnvOptions = {}) =>
          scrubHermesEnv(env, {
            ...opts,
            ...(opts.allowlist === undefined && deps.subprocessAllowlist !== undefined
              ? { allowlist: deps.subprocessAllowlist }
              : {}),
            ...(opts.testHarness === undefined && deps.testHarness !== undefined
              ? { testHarness: deps.testHarness }
              : {}),
          }),
        prefixes: [...HERMES_ENV_CONFIG_PREFIXES],
        exceptions: { ...HERMES_ENV_EXCEPTIONS },
      }
      ctx.services.set("hermes-env", service)
      ctx.log("hermes-env ready", { prefixes: HERMES_ENV_CONFIG_PREFIXES.length })
      return {}
    },
  })
}
