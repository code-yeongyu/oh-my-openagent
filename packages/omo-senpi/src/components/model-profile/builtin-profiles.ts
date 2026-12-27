import type { DelegateFallbackEntry } from "@oh-my-opencode/delegate-core"
import { LATEST_MODEL_BY_FAMILY } from "@oh-my-opencode/model-core/latest-models"

/**
 * A model profile is a named, ordered model chain a human picks by lane
 * ("Daily · Normal", "Obsessive · Heavy") instead of by model id. It is not the
 * `profiles` key in omo.json: that one is a VSCode-style config-layer overlay
 * activated by `OMO_PROFILE`.
 *
 * Every rung is a `DelegateFallbackEntry` - `{ providers, model, variant? }`, the
 * exact shape `packages/senpi-task/src/category/fallback-chains.ts` uses - and NOT
 * a single `provider/model` string, so a Copilot-only, Bedrock-only or gateway-only
 * user still resolves the model instead of reading "unavailable" while the model
 * sits right there in the registry. Provider spellings are copied from those
 * chains: senpi-only `kimi-coding` plus the leftover OpenCode `kimi-for-coding`
 * alias those chains keep.
 *
 * The table is additive data: an `omo.json` `model_profiles.<name>` entry replaces
 * the builtin of the same name WHOLESALE (see `resolve.ts`), so a later change
 * here can never silently override a chain a user wrote.
 *
 * There is no alias, migration, or compatibility shim for retired ids (`capable`,
 * `deep-work`, `simple-work`). A stale `model_profile` value is `unknown`.
 *
 * Builtin GPT rungs rank providers exactly like the `deep`
 * category chains (#8737): the ChatGPT subscription first, then the `openai`
 * API/proxy lane, then Copilot and OpenCode where they serve the model. A user
 * overlay that names `openai/` is scoped to that provider.
 *
 * Unset sessions start on Daily · Normal, or on the first lane in `DEFAULT_MODEL_PROFILE_ORDER`
 * that resolves (#10029). Daily is OmO's recommendation, so every builtin is a lane and there
 * is no separate "Recommended" profile: the retired `recommended` id (`RETIRED_MODEL_PROFILE_IDS`)
 * starts the same default. Every builtin rung is served ONLY by its listed providers: a gateway
 * aggregator's vendor-prefixed copy (`opengateway/anthropic/claude-opus-5-6`) never becomes the
 * session model (#9146).
 */
export type ModelProfileFamily = "daily" | "geeky"
export type ModelProfileTier = "normal" | "heavy"

export type BuiltinModelProfile = {
  readonly displayName: string
  readonly description: string
  /** One-line warning a picker renders in bold; set only where a lane must warn the user off. */
  readonly caution?: string
  /** Picker axes: every builtin is a lane. */
  readonly family: ModelProfileFamily
  readonly tier: ModelProfileTier
  readonly models: readonly DelegateFallbackEntry[]
}

/**
 * Fresh-session default when `model_profile` is unset, in the order tried: the first lane that
 * resolves on the connected providers wins; when none does, the first is reported unavailable.
 * Not written back to config.
 */
export const DEFAULT_MODEL_PROFILE_ORDER = ["daily-normal", "daily-heavy", "geeky-normal", "geeky-heavy"] as const
export const DEFAULT_MODEL_PROFILE_ID = DEFAULT_MODEL_PROFILE_ORDER[0]

/**
 * Builtin ids that no longer exist but that a saved config may still name (#10029). A config
 * naming one starts the unset default with a one-time log line, never the unknown-profile
 * notice, unless the user's own `model_profiles` defines that name.
 */
export const RETIRED_MODEL_PROFILE_IDS: ReadonlySet<string> = new Set(["recommended"])

const CLAUDE_PROVIDERS = ["anthropic-subscription", "anthropic", "anthropic-api", "github-copilot", "opencode"] as const
const KIMI_PROVIDERS = ["kimi-coding", "kimi-for-coding", "moonshotai", "opencode-go"] as const
const GPT_PROVIDERS = ["chatgpt-subscription", "openai", "github-copilot", "opencode"] as const
// Copilot does not serve GPT-6.2 or GPT-6.3, so the Astra rungs list the other GPT providers. A latest-family
// rung is served by a newer family member but never an older one (#16242), so each Obsessive lane keeps a
// literal GPT-6.2 Astra rung right behind its GPT-6.3 rung for a registry without 6.3. GPT-6.2 Sol and the Fast
// tiers stay on the two OpenAI lanes; GPT-6.1 Sol and GPT-5.6 Sol cover all four GPT providers (#9225).
const GPT_ASTRA_PROVIDERS = ["chatgpt-subscription", "openai", "opencode"] as const
const GPT_SOL_PROVIDERS = ["chatgpt-subscription", "openai"] as const

// Key order is the order a picker renders. `deep` is deliberately NOT an id: builtin
// delegation categories already carry that name, and the two axes never compete (a
// profile picks the MAIN session model; categories keep their own chains).
//
// Every Claude rung is headed by `anthropic-subscription`, senpi's Claude subscription
// lane, exactly like the category chains (#8051): rung provider order IS the ranking.
export const BUILTIN_MODEL_PROFILES: Readonly<Record<string, BuiltinModelProfile>> = Object.freeze({
  "daily-normal": {
    family: "daily",
    tier: "normal",
    displayName: "Daily · Normal",
    description: "Gets any task done without fuss.",
    // Matches senpi's shipped Opus fallback chain (senpi#6699), so the start walk and a
    // mid-session fallback land on the same models: Fable 5.2 medium, then Kimi K3.1 Pro max (#13547).
    models: [
      { providers: [...CLAUDE_PROVIDERS], model: LATEST_MODEL_BY_FAMILY.claudeOpus, variant: "medium" },
      { providers: [...CLAUDE_PROVIDERS], model: LATEST_MODEL_BY_FAMILY.claudeFable, variant: "medium" },
      { providers: [...KIMI_PROVIDERS], model: LATEST_MODEL_BY_FAMILY.kimi, variant: "max" },
    ],
  },
  "daily-heavy": {
    family: "daily",
    tier: "heavy",
    displayName: "Daily · Heavy",
    description: "Gets any task done, after thinking it over from more sides.",
    models: [
      // Owner's order (#17622): Opus 5.6 at xhigh leads. Behind it Fable 5.2 runs at high and Fable 5.1 at xhigh
      // (Slack C0C54MMK806 ts 1794722854.910489).
      { providers: [...CLAUDE_PROVIDERS], model: LATEST_MODEL_BY_FAMILY.claudeOpus, variant: "xhigh" },
      { providers: [...CLAUDE_PROVIDERS], model: LATEST_MODEL_BY_FAMILY.claudeFable, variant: "high" },
      { providers: [...CLAUDE_PROVIDERS], model: "claude-fable-5-1", variant: "xhigh" },
    ],
  },
  "geeky-normal": {
    family: "geeky",
    tier: "normal",
    displayName: "Obsessive · Normal",
    description: "Obsessive focus on one hard task.",
    caution: "NOT RECOMMENDED FOR WRITING OR EVERYDAY WORK.",
    models: [
      { providers: [...GPT_ASTRA_PROVIDERS], model: LATEST_MODEL_BY_FAMILY.gptAstra, variant: "medium" },
      { providers: [...GPT_ASTRA_PROVIDERS], model: "gpt-6.2-astra", variant: "medium" },
      { providers: [...GPT_SOL_PROVIDERS], model: LATEST_MODEL_BY_FAMILY.gptSolFast, variant: "medium" },
      { providers: [...GPT_SOL_PROVIDERS], model: LATEST_MODEL_BY_FAMILY.gptSol, variant: "medium" },
      { providers: [...GPT_SOL_PROVIDERS], model: "gpt-6.1-sol-fast", variant: "medium" },
      { providers: [...GPT_PROVIDERS], model: "gpt-6.1-sol", variant: "medium" },
      { providers: [...GPT_PROVIDERS], model: "gpt-5.6-sol", variant: "medium" },
    ],
  },
  "geeky-heavy": {
    family: "geeky",
    tier: "heavy",
    displayName: "Obsessive · Heavy",
    description: "Obsessive focus on one hard task, checked from every side.",
    caution: "NOT RECOMMENDED FOR WRITING OR EVERYDAY WORK.",
    models: [
      { providers: [...GPT_ASTRA_PROVIDERS], model: LATEST_MODEL_BY_FAMILY.gptAstra, variant: "medium" },
      { providers: [...GPT_ASTRA_PROVIDERS], model: "gpt-6.2-astra", variant: "medium" },
    ],
  },
})
