// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` plugins/model-providers/*/plugin.yaml +
// __init__.py @ the census pin (S2-P01..P37 in
// .omo/plans/omo-opencode-port/research/hermes/02-providers-auth.md
// section 1; providers/base.py lines 211/229 defaults: chat wire +
// api_key auth). No Hermes code copied; the profile roster below is data
// lowered from the manifests and re-derived per directory.
//
// Per-row derivation (S2 row -> profile ids, plugin dir):
//   P01 actual | P02 ai-gateway | P03 alibaba+alibaba-cn+alibaba-token-plan
//   +alibaba-token-plan-cn | P04 alibaba-coding-plan(+ -cn)
//   P05 anthropic | P06 arcee (LEGACY ApiEndpoint lowering, flags below)
//   P07 azure-foundry | P08 bedrock | P09 commandcode(+ -anthropic)
//   P10 custom | P11 deepinfra | P12 deepseek | P13 fireworks | P14 gmi
//   P15 huggingface | P16 kilocode | P17 kimi-coding(+ -cn)
//   P18 lmstudio | P19 meta-ai | P20 minimax+minimax-cn+minimax-oauth
//   P21 nebius-token-factory | P22 nous | P23 novita | P24 nvidia
//   P25 ollama-cloud | P26 openai-codex | P27 opencode-zen+opencode-go
//   P28 openrouter | P29 qwen-oauth | P30 router | P31 stepfun
//   P32 tencent-tokenhub | P33 upstage | P34 vertex | P35 xai
//   P36 xiaomi | P37 zai
// 37 plugin dirs registering 46 profiles. Registry-only rows with no
// plugin dir (openai-api, tencent-tokenplan) are appended flagged
// `registryOnly`, never as invented plugin dirs.

export type HermesProviderWire =
  | "openai-compat"
  | "anthropic"
  | "bedrock"
  | "vertex"
  | "azure"
  | "codex-responses"
  | "custom"

export type HermesProviderAuthMode =
  | "api-key"
  | "oauth"
  | "device"
  | "pkce"
  | "none-local"
  | "subscription"
  | "aws-sdk"

export type HermesModelsSource = "live" | "live-override" | "static" | "no-list" | "dev-id"

export interface HermesProviderProfile {
  id: string
  /** Plugin directory under plugins/model-providers/, or null for registry-only rows. */
  pluginDir: string | null
  wire: HermesProviderWire
  authMode: HermesProviderAuthMode
  /** Env var name carrying a custom base URL (a URL name, never a secret value). */
  baseUrlEnv?: string
  baseUrlDefault?: string
  /** Env var NAMES whose values are credential material. Names only; values resolve via hermes-secret-store at use time. */
  envKeyNames: readonly string[]
  modelsSource: HermesModelsSource
  modelsDevId?: string
  /** True for PROVIDER_REGISTRY-only rows (openai-api, tencent-tokenplan). */
  registryOnly?: boolean
  /** True for the legacy ModelProvider/ApiEndpoint registration (arcee). */
  legacyApi?: boolean
  aliases?: readonly string[]
  fallbackModels?: readonly string[]
  s2Row: string
  note?: string
}

type ProfileInput = Omit<HermesProviderProfile, "envKeyNames" | "aliases" | "fallbackModels"> & {
  envKeyNames?: readonly string[]
  aliases?: readonly string[]
  fallbackModels?: readonly string[]
}

function profile(input: ProfileInput): HermesProviderProfile {
  return {
    envKeyNames: [],
    aliases: [],
    ...input,
  }
}

const P = profile

export const HERMES_PROVIDER_PROFILES: readonly HermesProviderProfile[] = [
  P({ id: "actual", pluginDir: "actual", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.actual.inc/v1", envKeyNames: ["ACTUAL_API_KEY"], modelsSource: "live-override", s2Row: "S2-P01" }),
  P({ id: "ai-gateway", pluginDir: "ai-gateway", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://ai-gateway.vercel.sh/v1", envKeyNames: ["AI_GATEWAY_API_KEY"], modelsSource: "live", modelsDevId: "vercel", aliases: ["vercel"], s2Row: "S2-P02" }),
  P({ id: "alibaba", pluginDir: "alibaba", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", envKeyNames: ["DASHSCOPE_API_KEY"], modelsSource: "live", s2Row: "S2-P03" }),
  P({ id: "alibaba-cn", pluginDir: "alibaba", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://dashscope.aliyuncs.com/compatible-mode/v1", baseUrlEnv: "DASHSCOPE_CN_BASE_URL", envKeyNames: ["DASHSCOPE_API_KEY"], modelsSource: "live", s2Row: "S2-P03" }),
  P({ id: "alibaba-token-plan", pluginDir: "alibaba", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", envKeyNames: ["ALIBABA_TOKEN_PLAN_API_KEY"], modelsSource: "live", s2Row: "S2-P03" }),
  P({ id: "alibaba-token-plan-cn", pluginDir: "alibaba", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", envKeyNames: ["ALIBABA_TOKEN_PLAN_CN_API_KEY"], modelsSource: "live", s2Row: "S2-P03" }),
  P({ id: "alibaba-coding-plan", pluginDir: "alibaba-coding-plan", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://coding-intl.dashscope.aliyuncs.com/v1", baseUrlEnv: "ALIBABA_CODING_PLAN_BASE_URL", envKeyNames: ["ALIBABA_CODING_PLAN_API_KEY", "DASHSCOPE_API_KEY"], modelsSource: "live", s2Row: "S2-P04" }),
  P({ id: "alibaba-coding-plan-cn", pluginDir: "alibaba-coding-plan", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://coding.dashscope.aliyuncs.com/v1", baseUrlEnv: "ALIBABA_CODING_PLAN_CN_BASE_URL", envKeyNames: ["ALIBABA_CODING_PLAN_CN_API_KEY", "DASHSCOPE_API_KEY"], modelsSource: "live", s2Row: "S2-P04" }),
  P({ id: "anthropic", pluginDir: "anthropic", wire: "anthropic", authMode: "api-key", baseUrlDefault: "https://api.anthropic.com", envKeyNames: ["ANTHROPIC_API_KEY", "ANTHROPIC_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"], modelsSource: "live-override", s2Row: "S2-P05", note: "env slot also carries OAuth tokens routed to Bearer by the wire adapter" }),
  P({ id: "arcee", pluginDir: "arcee", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.arcee.ai/api/v1", envKeyNames: ["ARCEEAI_API_KEY"], modelsSource: "live", legacyApi: true, s2Row: "S2-P06", note: "legacy ModelProvider/ApiEndpoint registration, lowered to this shape" }),
  P({ id: "azure-foundry", pluginDir: "azure-foundry", wire: "azure", authMode: "api-key", baseUrlEnv: "AZURE_FOUNDRY_BASE_URL", envKeyNames: ["AZURE_FOUNDRY_API_KEY"], modelsSource: "live", s2Row: "S2-P07", note: "base URL is per-resource and user-supplied; Entra callable is the wire-adapter path" }),
  P({ id: "bedrock", pluginDir: "bedrock", wire: "bedrock", authMode: "aws-sdk", baseUrlDefault: "https://bedrock-runtime.us-east-1.amazonaws.com", modelsSource: "no-list", modelsDevId: "amazon-bedrock", s2Row: "S2-P08", note: "AWS credential chain, never an env key" }),
  P({ id: "commandcode", pluginDir: "commandcode", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.commandcode.ai/provider/v1", baseUrlEnv: "COMMANDCODE_BASE_URL", envKeyNames: ["COMMANDCODE_API_KEY"], modelsSource: "live-override", s2Row: "S2-P09" }),
  P({ id: "commandcode-anthropic", pluginDir: "commandcode", wire: "anthropic", authMode: "api-key", baseUrlDefault: "https://api.commandcode.ai/provider/v1", baseUrlEnv: "COMMANDCODE_ANTHROPIC_BASE_URL", envKeyNames: ["COMMANDCODE_API_KEY"], modelsSource: "live-override", s2Row: "S2-P09", note: "Bearer auth on the anthropic wire" }),
  P({ id: "custom", pluginDir: "custom", wire: "custom", authMode: "api-key", envKeyNames: [], modelsSource: "live-override", aliases: ["ollama", "local", "vllm", "llamacpp", "llama.cpp"], s2Row: "S2-P10", note: "credential comes from the declared providers.<id> entry or key_cmd; base URL user-configured" }),
  P({ id: "deepinfra", pluginDir: "deepinfra", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.deepinfra.com/v1/openai", baseUrlEnv: "DEEPINFRA_BASE_URL", envKeyNames: ["DEEPINFRA_API_KEY"], modelsSource: "live", s2Row: "S2-P11" }),
  P({ id: "deepseek", pluginDir: "deepseek", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.deepseek.com/v1", envKeyNames: ["DEEPSEEK_API_KEY"], modelsSource: "live", fallbackModels: ["deepseek-v4-pro", "deepseek-flash"], s2Row: "S2-P12" }),
  P({ id: "fireworks", pluginDir: "fireworks", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.fireworks.ai/inference/v1", envKeyNames: ["FIREWORKS_API_KEY"], modelsSource: "live", s2Row: "S2-P13" }),
  P({ id: "gmi", pluginDir: "gmi", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.gmi-serving.com/v1", baseUrlEnv: "GMI_BASE_URL", envKeyNames: ["GMI_API_KEY"], modelsSource: "live", s2Row: "S2-P14" }),
  P({ id: "huggingface", pluginDir: "huggingface", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://router.huggingface.co/v1", envKeyNames: ["HF_TOKEN"], modelsSource: "live", fallbackModels: ["Qwen/Qwen3.5-72B-Instruct"], s2Row: "S2-P15" }),
  P({ id: "kilocode", pluginDir: "kilocode", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.kilo.ai/api/gateway", envKeyNames: ["KILOCODE_API_KEY"], modelsSource: "live", s2Row: "S2-P16" }),
  P({ id: "kimi-coding", pluginDir: "kimi-coding", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.moonshot.ai/v1", envKeyNames: ["KIMI_API_KEY", "KIMI_CODING_API_KEY"], modelsSource: "live-override", aliases: ["kimi"], s2Row: "S2-P17" }),
  P({ id: "kimi-coding-cn", pluginDir: "kimi-coding", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.moonshot.cn/v1", envKeyNames: ["KIMI_CN_API_KEY"], modelsSource: "live-override", s2Row: "S2-P17" }),
  P({ id: "lmstudio", pluginDir: "lmstudio", wire: "openai-compat", authMode: "none-local", baseUrlEnv: "LM_BASE_URL", envKeyNames: ["LM_API_KEY"], modelsSource: "no-list", s2Row: "S2-P18", note: "no loopback default in the profile; runtime default http://127.0.0.1:1234/v1" }),
  P({ id: "meta-ai", pluginDir: "meta-ai", wire: "codex-responses", authMode: "api-key", baseUrlDefault: "https://api.meta.ai/v1", baseUrlEnv: "META_BASE_URL", envKeyNames: ["MODEL_API_KEY", "META_API_KEY", "META_MODEL_API_KEY"], modelsSource: "live-override", fallbackModels: ["muse-spark-1.2"], s2Row: "S2-P19" }),
  P({ id: "minimax", pluginDir: "minimax", wire: "anthropic", authMode: "api-key", baseUrlDefault: "https://api.minimax.io/anthropic", envKeyNames: ["MINIMAX_API_KEY"], modelsSource: "live", s2Row: "S2-P20" }),
  P({ id: "minimax-cn", pluginDir: "minimax", wire: "anthropic", authMode: "api-key", baseUrlDefault: "https://api.minimaxi.com/anthropic", envKeyNames: ["MINIMAX_CN_API_KEY"], modelsSource: "live", s2Row: "S2-P20" }),
  P({ id: "minimax-oauth", pluginDir: "minimax", wire: "anthropic", authMode: "oauth", baseUrlDefault: "https://api.minimax.io/anthropic", modelsSource: "live", s2Row: "S2-P20", note: "OAuth tokens live in the auth store (user-code flow), never an env key" }),
  P({ id: "nebius-token-factory", pluginDir: "nebius-token-factory", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.tokenfactory.nebius.com/v1", baseUrlEnv: "NEBIUS_BASE_URL", envKeyNames: ["NEBIUS_API_KEY", "NEBIUS_TOKEN_FACTORY_API_KEY"], modelsSource: "live", s2Row: "S2-P21" }),
  P({ id: "nous", pluginDir: "nous", wire: "openai-compat", authMode: "device", baseUrlDefault: "https://inference-api.nousresearch.com/v1", envKeyNames: ["NOUS_API_KEY"], modelsSource: "live", fallbackModels: ["hermes-3-405b", "hermes-3-70b"], s2Row: "S2-P22", note: "NOUS_API_KEY env is a fallback slot only; device-code OAuth is primary" }),
  P({ id: "novita", pluginDir: "novita", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.novita.ai/openai/v1", baseUrlEnv: "NOVITA_BASE_URL", envKeyNames: ["NOVITA_API_KEY"], modelsSource: "live", s2Row: "S2-P23" }),
  P({ id: "nvidia", pluginDir: "nvidia", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://integrate.api.nvidia.com/v1", envKeyNames: ["NVIDIA_API_KEY"], modelsSource: "live", fallbackModels: ["nvidia/llama-3.1-nemotron-70b-instruct"], s2Row: "S2-P24" }),
  P({ id: "ollama-cloud", pluginDir: "ollama-cloud", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://ollama.com/v1", envKeyNames: ["OLLAMA_API_KEY"], modelsSource: "live", s2Row: "S2-P25" }),
  P({ id: "openai-codex", pluginDir: "openai-codex", wire: "codex-responses", authMode: "oauth", baseUrlDefault: "https://chatgpt.com/backend-api/codex", modelsSource: "dev-id", modelsDevId: "openai", s2Row: "S2-P26", note: "tokens in the auth store, never an env key" }),
  P({ id: "opencode-zen", pluginDir: "opencode-zen", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://opencode.ai/zen/v1", envKeyNames: ["OPENCODE_ZEN_API_KEY"], modelsSource: "live", s2Row: "S2-P27", note: "wire is per-model in core (some models speak anthropic under /v1/messages)" }),
  P({ id: "opencode-go", pluginDir: "opencode-zen", wire: "openai-compat", authMode: "subscription", baseUrlDefault: "https://opencode.ai/zen/go/v1", envKeyNames: ["OPENCODE_GO_API_KEY"], modelsSource: "live", s2Row: "S2-P27" }),
  P({ id: "openrouter", pluginDir: "openrouter", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://openrouter.ai/api/v1", envKeyNames: ["OPENROUTER_API_KEY"], modelsSource: "live-override", s2Row: "S2-P28", note: "PKCE flow mints a user-controlled API key; no refresh token exists" }),
  P({ id: "qwen-oauth", pluginDir: "qwen-oauth", wire: "openai-compat", authMode: "oauth", baseUrlDefault: "https://portal.qwen.ai/v1", envKeyNames: ["QWEN_API_KEY"], modelsSource: "live", modelsDevId: "alibaba", s2Row: "S2-P29", note: "borrowed-CLI flow discontinued 2026-04-15; see hermes-auth-flows qwen refusal" }),
  P({ id: "router", pluginDir: "router", wire: "codex-responses", authMode: "api-key", baseUrlDefault: "https://api.router.com/v1", baseUrlEnv: "RAMP_ROUTER_BASE_URL", envKeyNames: ["RAMP_ROUTER_API_KEY", "ROUTER_API_KEY"], modelsSource: "live-override", s2Row: "S2-P30", note: "Responses-only; account-scoped catalog, no static fallback models" }),
  P({ id: "stepfun", pluginDir: "stepfun", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.stepfun.ai/step_plan/v1", envKeyNames: ["STEPFUN_API_KEY"], modelsSource: "live", s2Row: "S2-P31" }),
  P({ id: "tencent-tokenhub", pluginDir: "tencent-tokenhub", wire: "openai-compat", authMode: "api-key", baseUrlEnv: "TOKENHUB_BASE_URL", envKeyNames: ["TOKENHUB_API_KEY"], modelsSource: "static", s2Row: "S2-P32", note: "plugin leaves base_url empty by design; endpoint https://tokenhub.tencentmaas.com/v1 lives in the auth registry row" }),
  P({ id: "upstage", pluginDir: "upstage", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.upstage.ai/v1", baseUrlEnv: "UPSTAGE_BASE_URL", envKeyNames: ["UPSTAGE_API_KEY"], modelsSource: "live", fallbackModels: ["solar-pro3"], s2Row: "S2-P33" }),
  P({ id: "vertex", pluginDir: "vertex", wire: "vertex", authMode: "oauth", baseUrlDefault: "https://aiplatform.googleapis.com", modelsSource: "no-list", modelsDevId: "google-vertex", s2Row: "S2-P34", note: "service-account JSON or ADC mints a bearer; a credentials-file path must never be read as an api key" }),
  P({ id: "xai", pluginDir: "xai", wire: "codex-responses", authMode: "api-key", baseUrlDefault: "https://api.x.ai/v1", envKeyNames: ["XAI_API_KEY"], modelsSource: "live", s2Row: "S2-P35", note: "API-key route; the OAuth SuperGrok route is the separate xai-oauth registry row (device flow)" }),
  P({ id: "xiaomi", pluginDir: "xiaomi", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.xiaomimimo.com/v1", envKeyNames: ["XIAOMI_API_KEY"], modelsSource: "live", s2Row: "S2-P36" }),
  P({ id: "zai", pluginDir: "zai", wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.z.ai/api/paas/v4", baseUrlEnv: "GLM_BASE_URL", envKeyNames: ["GLM_API_KEY", "ZAI_API_KEY", "Z_AI_API_KEY"], modelsSource: "live", fallbackModels: ["glm-5.2", "glm-5", "glm-4-9b"], s2Row: "S2-P37", note: "runtime base URL is per-key endpoint detection (coding/global/CN)" }),
  // Registry-only rows (no plugin dir; generic api-key chat semantics).
  P({ id: "openai-api", pluginDir: null, wire: "openai-compat", authMode: "api-key", baseUrlDefault: "https://api.openai.com/v1", envKeyNames: ["OPENAI_API_KEY"], modelsSource: "live", registryOnly: true, s2Row: "registry-only", note: "PROVIDER_REGISTRY row only; no plugin dir exists and none must be invented" }),
  P({ id: "tencent-tokenplan", pluginDir: null, wire: "openai-compat", authMode: "api-key", envKeyNames: ["TENCENT_TOKENPLAN_API_KEY"], modelsSource: "static", registryOnly: true, s2Row: "registry-only", note: "PROVIDER_REGISTRY row only; no plugin dir exists and none must be invented" }),
]

export const HERMES_PLUGIN_PROFILES: readonly HermesProviderProfile[] = HERMES_PROVIDER_PROFILES.filter((p) => p.registryOnly !== true)
export const HERMES_REGISTRY_ONLY_PROFILES: readonly HermesProviderProfile[] = HERMES_PROVIDER_PROFILES.filter((p) => p.registryOnly === true)

/** 37 plugin dirs / 46 plugin profiles (the census denominator). */
export const HERMES_PROVIDER_DIR_COUNT = 37
export const HERMES_PROVIDER_PROFILE_COUNT = HERMES_PLUGIN_PROFILES.length

const BY_ID = new Map<string, HermesProviderProfile>()
const BY_ALIAS = new Map<string, HermesProviderProfile>()
for (const profile of HERMES_PROVIDER_PROFILES) {
  BY_ID.set(profile.id, profile)
  for (const alias of profile.aliases ?? []) BY_ALIAS.set(alias, profile)
}

/** Profile lookup by id or declared alias (custom aliases ollama/local/vllm/... resolve to `custom`). */
export function getHermesProviderProfile(id: unknown): HermesProviderProfile | undefined {
  if (typeof id !== "string" || id.trim() === "") return undefined
  const key = id.trim().toLowerCase()
  return BY_ID.get(key) ?? BY_ALIAS.get(key)
}

export function listHermesProviderProfiles(opts: { registryOnly?: boolean; wire?: HermesProviderWire } = {}): HermesProviderProfile[] {
  return HERMES_PROVIDER_PROFILES.filter((profile) => {
    if (opts.registryOnly !== undefined && (profile.registryOnly === true) !== opts.registryOnly) return false
    if (opts.wire !== undefined && profile.wire !== opts.wire) return false
    return true
  }).map((profile) => ({ ...profile, envKeyNames: [...profile.envKeyNames], aliases: [...(profile.aliases ?? [])] }))
}
