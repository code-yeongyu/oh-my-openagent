// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` providers/__init__.py registry +
// providers/base.py ProviderProfile hooks (S2-C01/C03/C08) +
// hermes_cli/auth_declared_providers.py (S2-A10 declared providers) +
// agent/models_dev.py catalog ingestion (S2-C09/C10) in
// .omo/plans/omo-opencode-port/research/hermes/02-providers-auth.md
// sections 1-2,4. No Hermes code copied.
//
// The registry is data plus pure resolution: no fetch at import or
// instantiation, and model listing runs only through an injected
// fetcher dep. Endpoint resolution honors the W1 env disposition
// (hermes-env.ts classified secret-class names are ref material):
// secret-class env names are NEVER read as literal config values --
// they surface only as `env:NAME` refs, and a literal credential
// supplied in config position refuses without echoing it (via the W1
// hermes-secret-store ref grammar).

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import { classifyHermesEnvName } from "./hermes-env.ts"
import {
  catalogModelFor,
  hermesModelCapabilitiesOf,
  parseHermesModelCatalog,
  type HermesModelCapabilities,
  type HermesModelCatalog,
  type HermesModelMetadata,
} from "./hermes-model-catalog.ts"
import {
  getHermesProviderProfile,
  listHermesProviderProfiles,
  HERMES_PROVIDER_PROFILES,
  type HermesProviderProfile,
} from "./hermes-provider-profiles.ts"
import { parseHermesSecretRef } from "./hermes-secret-store.ts"

export type HermesEndpointRefusalCode =
  | "unknown_profile"
  | "literal_secret_refused"
  | "invalid_base_url"
  | "secret_class_base_url_refused"
  | "no_fetcher"
  | "no_model_listing"

export interface HermesResolvedEndpoint {
  ok: true
  profileId: string
  wire: HermesProviderProfile["wire"]
  authMode: HermesProviderProfile["authMode"]
  baseUrl: string
  baseUrlSource: "config" | "env" | "profile-default" | "unset"
  /** `env:NAME` refs for configured credential env names present in deps.env. Names only, never values. */
  credentialRefs: string[]
  /** Every env key name this profile declares (names only). */
  credentialEnvNames: string[]
  credentialChain: readonly string[]
  modelsSource: HermesProviderProfile["modelsSource"]
  modelsDevId?: string
}

export type HermesEndpointResult =
  | HermesResolvedEndpoint
  | { ok: false; code: HermesEndpointRefusalCode; error: string; hint: string; profileId: string }

function refusal(code: HermesEndpointRefusalCode, error: string, hint: string, profileId: string): HermesEndpointResult {
  return { ok: false, code, error, hint, profileId }
}

/**
 * Whether an env var NAME is secret-class under the W1 disposition
 * (hermes-env.ts): HERMES_* names take the W1 classifier; other
 * provider key names take the same suffix/segment rule the W1 scrubber
 * applies to generic provider tokens.
 */
export function isHermesSecretClassEnvName(name: string): boolean {
  if (name.startsWith("HERMES_")) {
    return classifyHermesEnvName(name).class !== "ignored" && classifyHermesEnvName(name).class === "honored-secret-ref"
  }
  return /(_API_KEY|_APIKEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_PRIVATE_KEY|_ACCESS_KEY|_CREDENTIALS?)(_|$)/.test(name) || name.endsWith("_AUTH")
}

const WIRE_CHAINS: Readonly<Record<string, readonly string[]>> = {
  bedrock: ["env", "profile", "sso", "instance-metadata"],
  vertex: ["vertex-credentials-env", "google-application-credentials", "adc"],
  azure: ["env-service-principal", "workload-identity", "managed-identity", "vscode", "azure-cli", "azd", "powershell", "broker"],
}

export interface ResolveHermesEndpointDeps {
  env?: Record<string, string | undefined>
  /** Config base URL (non-secret). */
  configBaseUrl?: string
  /** Credential config position: must be a secret REF (env:/file:/keystore:). A literal value refuses. */
  configCredential?: string
  /** Declared-provider credential ref from a providers.<id> block (S2-A10). Must be ref-shaped. */
  declaredRef?: string
}

function validHttpUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === "http:" || url.protocol === "https:"
  } catch {
    return false
  }
}

/**
 * Resolves one profile's endpoint. Precedence for the base URL:
 * config > profile baseUrlEnv (a URL name, honored only when it is not
 * secret-class) > profile default > unset. Credential env names are
 * surfaced as refs only; the env VALUES are never read into the
 * result, and a literal credential in config position refuses.
 */
export function resolveHermesEndpoint(profileRef: string, deps: ResolveHermesEndpointDeps = {}): HermesEndpointResult {
  const profile = getHermesProviderProfile(profileRef)
  if (profile === undefined) {
    return refusal("unknown_profile", "provider profile not found", "Pass a profile id from the hermes provider registry (for example nous, anthropic, openrouter).", String(profileRef ?? ""))
  }
  for (const candidate of [deps.configCredential, deps.declaredRef]) {
    if (candidate !== undefined && candidate !== "") {
      const parsed = parseHermesSecretRef(candidate)
      if (!parsed.ok) {
        return refusal("literal_secret_refused", "credential refused in config position: pass a secret ref (env:NAME, file:<path>, keystore:<service>/<name>)", "Keep the value in its store and reference it; literals never land in config.", profile.id)
      }
    }
  }
  const env = deps.env ?? {}
  let baseUrl = ""
  let baseUrlSource: HermesResolvedEndpoint["baseUrlSource"] = "unset"
  if (deps.configBaseUrl !== undefined && deps.configBaseUrl !== "") {
    if (!validHttpUrl(deps.configBaseUrl)) {
      return refusal("invalid_base_url", "base URL refused: not an absolute http(s) URL", "Pass an absolute https base URL for this profile.", profile.id)
    }
    baseUrl = deps.configBaseUrl
    baseUrlSource = "config"
  } else if (profile.baseUrlEnv !== undefined) {
    if (isHermesSecretClassEnvName(profile.baseUrlEnv)) {
      return refusal("secret_class_base_url_refused", "base URL refused: the profile URL env name is secret-class", "URL config must come from a non-secret name; credential names resolve only as refs.", profile.id)
    }
    const fromEnv = env[profile.baseUrlEnv]
    if (fromEnv !== undefined && fromEnv.trim() !== "") {
      baseUrl = fromEnv
      baseUrlSource = "env"
    }
  }
  if (baseUrl === "" && profile.baseUrlDefault !== undefined && profile.baseUrlDefault !== "") {
    baseUrl = profile.baseUrlDefault
    baseUrlSource = "profile-default"
  }
  // Presence-only probe: env values for credential names are never copied into the result.
  const credentialRefs: string[] = []
  if (deps.declaredRef !== undefined && deps.declaredRef !== "") credentialRefs.push(deps.declaredRef)
  else if (deps.configCredential !== undefined && deps.configCredential !== "") credentialRefs.push(deps.configCredential)
  for (const name of profile.envKeyNames) {
    const value = env[name]
    if (value !== undefined && value.trim() !== "") credentialRefs.push(`env:${name}`)
  }
  const result: HermesResolvedEndpoint = {
    ok: true,
    profileId: profile.id,
    wire: profile.wire,
    authMode: profile.authMode,
    baseUrl,
    baseUrlSource,
    credentialRefs,
    credentialEnvNames: [...profile.envKeyNames],
    credentialChain: WIRE_CHAINS[profile.wire] ?? ["env-ref"],
    modelsSource: profile.modelsSource,
  }
  if (profile.modelsDevId !== undefined) result.modelsDevId = profile.modelsDevId
  return result
}

export interface HermesProfileModelInfo {
  id: string
  metadata?: HermesModelMetadata
  capabilities?: HermesModelCapabilities
}

/** Metadata shape for one profile+model from a parsed catalog, applying the models.dev id mapping (S2-C09). */
export function hermesModelInfoFor(catalog: HermesModelCatalog | undefined, profileId: string, modelId: string): HermesProfileModelInfo | undefined {
  const profile = getHermesProviderProfile(profileId)
  if (profile === undefined || catalog === undefined) return undefined
  const providerId = profile.modelsDevId ?? profile.id
  const metadata = catalogModelFor(catalog, providerId, modelId) ?? catalogModelFor(catalog, profile.id, modelId)
  if (metadata === undefined) return undefined
  return { id: modelId, metadata, capabilities: hermesModelCapabilitiesOf(metadata) }
}

export type HermesFetchModelsResult =
  | { ok: true; source: "live" | "static" | "catalog"; models: string[] }
  | { ok: false; code: HermesEndpointRefusalCode | "fetch_failed" | "corrupt_catalog"; error: string; hint: string; profileId: string }

/**
 * Model listing through an injected fetcher only (S2-C01 fetch_models
 * distilled): LIVE profiles GET {base}/models (or the parsed catalog
 * when a models.dev catalog is supplied); NO-LIST profiles answer
 * their static fallback list or refuse honestly. The fetcher decides
 * transport/auth; this module never holds a credential value.
 */
export async function fetchHermesProfileModels(
  profileRef: string,
  deps: {
    endpoint?: ResolveHermesEndpointDeps
    fetcher?: (url: string) => Promise<unknown> | unknown
    catalog?: HermesModelCatalog
  } = {},
): Promise<HermesFetchModelsResult> {
  const profile = getHermesProviderProfile(profileRef)
  if (profile === undefined) {
    return { ok: false, code: "unknown_profile", error: "provider profile not found", hint: "Pass a profile id from the registry.", profileId: String(profileRef ?? "") }
  }
  if (profile.modelsSource === "no-list") {
    if (profile.fallbackModels !== undefined && profile.fallbackModels.length > 0) {
      return { ok: true, source: "static", models: [...profile.fallbackModels] }
    }
    return { ok: false, code: "no_model_listing", error: `${profile.id} does not list models over HTTP`, hint: "Use the curated/setup model list for this profile; no listing call was attempted.", profileId: profile.id }
  }
  const endpoint = resolveHermesEndpoint(profile.id, deps.endpoint ?? {})
  if (!endpoint.ok) return endpoint
  if (deps.catalog !== undefined) {
    const providerId = profile.modelsDevId ?? profile.id
    const entry = deps.catalog.providers[providerId] ?? deps.catalog.providers[profile.id]
    if (entry !== undefined) {
      return { ok: true, source: "catalog", models: Object.keys(entry.models) }
    }
  }
  if (endpoint.baseUrl === "") {
    if (profile.fallbackModels !== undefined && profile.fallbackModels.length > 0) {
      return { ok: true, source: "static", models: [...profile.fallbackModels] }
    }
    return { ok: false, code: "no_model_listing", error: `${profile.id} has no configured base URL to list from`, hint: "Configure a base URL (env or config) for this profile first.", profileId: profile.id }
  }
  if (deps.fetcher === undefined) {
    return { ok: false, code: "no_fetcher", error: "model listing refused: no fetcher configured", hint: "Inject a fetcher dep to list models; nothing was fetched.", profileId: profile.id }
  }
  const url = `${endpoint.baseUrl.replace(/\/+$/, "")}/models`
  let raw: unknown
  try {
    raw = await deps.fetcher(url)
  } catch {
    if (profile.fallbackModels !== undefined && profile.fallbackModels.length > 0) {
      return { ok: true, source: "static", models: [...profile.fallbackModels] }
    }
    return { ok: false, code: "fetch_failed", error: "model listing failed", hint: "Check the endpoint and retry; the static fallback list (if any) was unavailable.", profileId: profile.id }
  }
  const ids = extractModelIds(raw)
  if (ids === undefined) {
    return { ok: false, code: "corrupt_catalog", error: "model listing response had no recognizable model list", hint: "Treat the catalog as corrupt; do not cache it as empty.", profileId: profile.id }
  }
  return { ok: true, source: "live", models: ids }
}

function extractModelIds(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const ids = raw
      .map((entry) => (entry !== null && typeof entry === "object" ? (entry as Record<string, unknown>)["id"] : entry))
      .filter((value): value is string => typeof value === "string" && value !== "")
    return ids.length > 0 ? ids : undefined
  }
  if (raw !== null && typeof raw === "object") {
    const record = raw as Record<string, unknown>
    const data = record["data"]
    if (Array.isArray(data)) return extractModelIds(data)
    const models = record["models"]
    if (Array.isArray(models)) return extractModelIds(models)
    if (models !== null && typeof models === "object" && !Array.isArray(models)) {
      const ids = Object.keys(models as Record<string, unknown>)
      return ids.length > 0 ? ids : undefined
    }
  }
  return undefined
}

export interface HermesProvidersFeatureDeps {
  env?: Record<string, string | undefined>
  fetcher?: (url: string) => Promise<unknown> | unknown
  catalog?: HermesModelCatalog
}

export function parseHermesProvidersConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

/**
 * hermes-providers microlith (services-only, zero tools this wave).
 * Provides `hermes-providers`: profile lookup/listing, endpoint
 * resolution honoring the W1 env disposition, catalog metadata
 * projection, and injected-fetcher model listing. No fetch runs at
 * import or instantiation.
 */
export function createHermesProvidersFeature(deps: HermesProvidersFeatureDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-providers",
    apiVersion: 1,
    provides: ["hermes-providers"],
    configSchema: { parse: parseHermesProvidersConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        profiles: HERMES_PROVIDER_PROFILES,
        getProfile: (id: unknown) => getHermesProviderProfile(id),
        listProfiles: (opts?: { registryOnly?: boolean; wire?: HermesProviderProfile["wire"] }) => listHermesProviderProfiles(opts ?? {}),
        resolveEndpoint: (profileId: string, endpointDeps: ResolveHermesEndpointDeps = {}) =>
          resolveHermesEndpoint(profileId, { env: deps.env, ...endpointDeps }),
        modelInfoFor: (catalog: HermesModelCatalog | undefined, profileId: string, modelId: string) =>
          hermesModelInfoFor(catalog, profileId, modelId),
        capabilitiesFor: (catalog: HermesModelCatalog | undefined, profileId: string, modelId: string) =>
          hermesModelInfoFor(catalog, profileId, modelId)?.capabilities,
        parseCatalog: (input: unknown) => parseHermesModelCatalog(input),
        fetchModels: (profileId: string, opts: { endpoint?: ResolveHermesEndpointDeps; fetcher?: (url: string) => Promise<unknown> | unknown; catalog?: HermesModelCatalog } = {}) =>
          fetchHermesProfileModels(profileId, {
            endpoint: { env: deps.env, ...(opts.endpoint ?? {}) },
            ...(opts.fetcher !== undefined ? { fetcher: opts.fetcher } : deps.fetcher !== undefined ? { fetcher: deps.fetcher } : {}),
            ...(opts.catalog !== undefined ? { catalog: opts.catalog } : deps.catalog !== undefined ? { catalog: deps.catalog } : {}),
          }),
      }
      ctx.services.set("hermes-providers", service)
      ctx.log("hermes-providers ready", { profiles: HERMES_PROVIDER_PROFILES.length })
      return {}
    },
  })
}
