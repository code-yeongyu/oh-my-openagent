import type { ResolvedModelRecord, TaskRecord } from "../state"
import type { UsageLimitMemory } from "./usage-limit-memory"

// A provider answer that no other model on the SAME provider can fix: the stored credential is
// rejected (401, an invalid key, a lapsed subscription), has expired with only a fresh /login to renew it
// ("Meta session expired (status 403). Run `/login meta` ..."), or can no longer be refreshed. Every
// remaining rung on that provider would fail the same way, so runtime fallback moves on to another
// provider. An HTTP proxy's own login ("Proxy Authentication Required (407)") is not the provider's credential:
// every "authentication" phrasing below skips a word "proxy" right before it.
const CREDENTIAL_REJECTED =
  /\b401\b|unauthori[sz]ed|invalid_grant|oauth refresh failed|subscription is required|invalid api key|incorrect api key|(?<!proxy[ _-])authentication (?:failed|error)|\bthe account's oauth token was rejected\b|\bsession expired\b[^.]*\.\s*run\s+\W?\/login\b/i
// No credential at all for the provider (#10806): senpi refuses the request before it is sent ("No API key
// found for openai.", "No API key for provider: openai") or a login-only lane says it has no account or token
// ("no accounts: run /login cursor-cli-oauth", "Cursor access token is required"), a virtual model routes to a
// provider "which has no credentials", compaction finds "no credentials resolved for provider" on the session
// model, or the pinned Claude account "is not configured, and account fallback is off". The provider is signed out,
// so its sibling models fail the same way. A "/login" hint alone is not enough: senpi also names /login in
// guidance that is not about a missing credential ("No model selected", a Copilot 421 endpoint refresh, a
// third-party billing note, a model-scoped 403).
const CREDENTIAL_MISSING =
  /\bno api key (?:found |provided )?for\b|\bnot logged in\b|\bno (?:[\w-]+ ){0,3}accounts?(?: configured\b|:)|\bno [\w-]+ access token\b|(?<!proxy[ _-])authentication[_ ]failed|\bhas no credentials\b|\bno credentials resolved for provider\b|\baccount '[^'\n]*' for [\w-]+ is not configured\b/i
// "Cursor access token is required", "Radius authentication is required", "authentication_required": a signed-out
// provider, unless the text scopes the requirement to a model ("Authentication required for this model", or the
// failed model's id), which a sibling may not share. The absence phrasings above stay provider-wide even when they
// name a model: a key or an account belongs to the provider.
const CREDENTIAL_REQUIRED =
  /\b(?:access token|(?<!proxy[ _-])authentication) is required\b|(?<!proxy[ _-])authentication[_ ]required/i
// A 403 is ambiguous: a provider also answers it for ONE model the key may not use (tier, region,
// preview access, an organization that must be verified for that model), which a sibling model on
// the same provider does not share. A 403 counts as a credential rejection only when it names the
// account, credential, key, organization or subscription AND does not scope itself to a model -
// a model-scoped or ambiguous 403 keeps the provider's other rungs.
const FORBIDDEN = /\b403\b|forbidden/i
const ACCOUNT_SCOPED_403 = /account|credential|token|api[ _-]?key|organization|subscription/i
const MODEL_SCOPED = /\bmodels?\b/i

// A spent usage, quota or billing limit. Scoped to one model when the text names a model, a model family
// or premium models (a Fable-only weekly cap, Copilot premium requests); account-wide only when the text
// proves it (money, the provider naming the account or organization, a session window every model shares);
// any other limit is ambiguous: a weekly limit that names no family may still bind one family (#11383).
const USAGE_LIMIT =
  /quota|usage[_ ]limit|\bhit\s+your\b[^.]*\blimit\b|\b(?:session|weekly|monthly|daily|hourly|\d+[- ]hour)\s+limit\b|limit\s+exhausted|insufficient[_ ](?:quota|credits?|balance)|credit[_ ]balance|credits?[_ ]required|billing|blocking_limit/i
// A `/model` command hint (senpi's own limit text says "Switch to another provider with /model") names no model.
const MODEL_SCOPED_LIMIT = /(?<!\/)\bmodels?\b|\bpremium\b|\b(?:opus|sonnet|haiku|fable|mythos)\b/i
const ACCOUNT_SCOPED_LIMIT =
  /insufficient[_ ](?:quota|credits?|balance)|credit[_ ]balance|credits?[_ ]required|billing|\bsession\s+limit\b|\baccount\b|\borgani[sz]ation\b/i
// senpi writes "The <provider> account usage limit has been reached" for EVERY limit whose body names no model, so
// that wording proves nothing about scope.
const ENGINE_ACCOUNT_REWRITE = /\baccount usage limit has been reached\b/i

// The route does not serve the configured model id (#11355): the OpenAI-compatible `model_not_found` code and OpenAI's
// "The model `<id>` does not exist" prose, a gateway's "unknown provider for model", Anthropic's not_found_error whose
// message names the model ("model: <id>"; any other not_found_error is not one), and Google's "models/<id> is not found".
// The same shapes as senpi's matcher (senpi#4283). The answer is about that one model, like a usage limit scoped to it,
// so the next entry of the record's own chain takes over (a same-provider sibling included); it wins over every other
// class, a 401 in the same answer included.
const MODEL_NOT_FOUND =
  /\bmodel_not_found\b|\bunknown provider for model\b|\bthe model\s+[`'"]?[\w.:/-]+[`'"]?\s+does not exist\b|\bnot_found_error\b[^}]{0,120}?\bmodel:\s*[\w.:/-]|\bmodels\/[\w.:-]+ is not found\b/i

export function isModelNotFound(message: string): boolean {
  return MODEL_NOT_FOUND.test(message)
}

// CLIProxyAPI answers "unknown provider for model <id>" when no credential in its pool can serve the model at that
// moment (#10832), even though the route still lists it: the pool refills on its own, so one retry on the same rung
// is worth it before the chain moves on. Every other model_not_found wording stays a refusal of that model.
const PROXY_EMPTY_POOL = /\bunknown provider for model\b/i
export const SAME_RUNG_RETRY_DELAY_MS = 2_000

export function isProxyEmptyPool(message: string): boolean {
  return PROXY_EMPTY_POOL.test(message)
}

function sameRung(a: ResolvedModelRecord, b: ResolvedModelRecord): boolean {
  return a.provider === b.provider && a.model_id === b.model_id
}

/** The failed rung once more, when the proxy's pool was empty and this rung has not been retried yet. */
function proxyRetryRung(record: TaskRecord, failureMessage: string): ResolvedModelRecord | undefined {
  const current = record.resolved_model
  if (current === undefined || !isProxyEmptyPool(failureMessage)) return undefined
  const tries = (record.fallback_attempts ?? [current]).filter((attempt) => sameRung(attempt, current)).length
  return tries < 2 ? current : undefined
}

export type UsageLimitScope = "model" | "account" | "ambiguous"

export function usageLimitScope(message: string): UsageLimitScope | undefined {
  if (!USAGE_LIMIT.test(message)) return undefined
  if (MODEL_SCOPED_LIMIT.test(message)) return "model"
  return ACCOUNT_SCOPED_LIMIT.test(message.replace(ENGINE_ACCOUNT_REWRITE, "")) ? "account" : "ambiguous"
}

function namesModel(message: string, modelId?: string): boolean {
  return MODEL_SCOPED.test(message) || (modelId !== undefined && message.toLowerCase().includes(modelId.toLowerCase()))
}

function isMissingCredential(message: string, modelId?: string): boolean {
  return CREDENTIAL_MISSING.test(message) || (CREDENTIAL_REQUIRED.test(message) && !namesModel(message, modelId))
}

export function isCredentialFailure(message: string, modelId?: string): boolean {
  if (CREDENTIAL_REJECTED.test(message) || isMissingCredential(message, modelId)) return true
  if (!FORBIDDEN.test(message) || !ACCOUNT_SCOPED_403.test(message)) return false
  return !namesModel(message, modelId)
}

function providerOf(record: TaskRecord): string | undefined {
  if (record.resolved_model !== undefined) return record.resolved_model.provider
  const separator = record.model.indexOf("/")
  return separator > 0 ? record.model.slice(0, separator) : undefined
}

function modelIdOf(record: TaskRecord): string | undefined {
  if (record.resolved_model !== undefined) return record.resolved_model.model_id
  const separator = record.model.indexOf("/")
  return separator > 0 ? record.model.slice(separator + 1) : undefined
}

// The task manager has no session surface of its own (a desktop client, a headless run and the
// terminal all delegate), so the recovery names both re-authentication paths instead of a slash
// command only the interactive terminal handles.
/**
 * The terminal error text: a credential failure names the provider and how to restore it, and a spent
 * usage limit says the task stopped on it (and, when nothing was left, that no other model could take
 * over), so a single-model lane such as deep never ends on a bare provider error.
 */
export function terminalFailureMessage(record: TaskRecord | null | undefined, failureMessage: string): string {
  const provider = record == null ? undefined : providerOf(record)
  if (provider === undefined || record == null || isModelNotFound(failureMessage)) return failureMessage
  if (isCredentialFailure(failureMessage, modelIdOf(record))) {
    const missing = !CREDENTIAL_REJECTED.test(failureMessage) && isMissingCredential(failureMessage, modelIdOf(record))
    const cause = missing
      ? `No credentials for ${provider} were found; sign in to ${provider} (Provider authentication settings on the desktop, /login ${provider} in an interactive session) or add its API key`
      : `Credentials for ${provider} were rejected; re-authenticate ${provider} (Provider authentication settings on the desktop, /login ${provider} in an interactive session) or re-add its API key`
    return `${failureMessage}\n${cause}, or pin this category to another provider in omo.json.`
  }
  if (usageLimitScope(failureMessage) === undefined) return failureMessage
  const model = record.resolved_model === undefined ? record.model : `${provider}/${record.resolved_model.model_id}`
  const exhausted =
    runtimeFallbackCandidates(record, failureMessage).remaining.length === 0
      ? " No other model in its fallback chain could take over."
      : ""
  return `${failureMessage}\n${model} reached its usage limit, so this task stopped.${exhausted} Retry once the limit resets, or point this category at another provider or model in omo.json.`
}

export type RuntimeFallbackCandidates = {
  readonly remaining: readonly ResolvedModelRecord[]
  readonly skipped: readonly ResolvedModelRecord[]
  readonly limit?: UsageLimitScope
}

/** A same-provider hop proves scope only when the previous rung itself hit a usage limit or is the active probe. */
function previousRungOnProvider(record: TaskRecord, provider: string, limits?: UsageLimitMemory): boolean {
  const attempts = record.fallback_attempts ?? []
  const previous = attempts[attempts.length - 2]
  return (
    limits?.probeOf(record.task_id, record.notification.run_epoch)?.provider === provider ||
    (previous?.provider === provider && limits?.familySpent(provider, previous.model_id) === true)
  )
}

/**
 * The designated fallback list to walk after a failed turn: a dead credential or an account-wide usage limit drops
 * the failed provider's rungs (#9711). An ambiguous limit walks in list order, so the next rung on the same provider
 * is tried once; when that rung hits a limit too, the provider counts as spent and its other rungs drop (#11383).
 * A rung whose account or family limit is already remembered spent is skipped. Only the record's own chain is ever
 * walked: every candidate comes from `record.fallback_models`.
 */
export function runtimeFallbackCandidates(
  record: TaskRecord,
  failureMessage: string,
  limits?: UsageLimitMemory,
): RuntimeFallbackCandidates {
  const all = record.fallback_models ?? []
  const known = all.filter((model) => limits?.familySpent(model.provider, model.model_id) === true)
  const fallbacks = all.filter((model) => !known.includes(model))
  if (isModelNotFound(failureMessage)) {
    const retry = proxyRetryRung(record, failureMessage)
    return { remaining: retry === undefined ? fallbacks : [retry, ...fallbacks], skipped: known }
  }
  const provider = providerOf(record)
  if (provider !== undefined && isCredentialFailure(failureMessage, modelIdOf(record))) {
    return {
      remaining: fallbacks.filter((model) => model.provider !== provider),
      skipped: [...known, ...fallbacks.filter((model) => model.provider === provider)],
    }
  }
  const limit = usageLimitScope(failureMessage)
  const accountSpent = provider !== undefined && limits?.accountSpent(provider) === true
  if (limit === undefined && !accountSpent) return { remaining: fallbacks, skipped: known }
  if (limit === "model" || provider === undefined)
    return { remaining: fallbacks, skipped: known, ...(limit === undefined ? {} : { limit }) }
  if (limit === "ambiguous" && !accountSpent && !previousRungOnProvider(record, provider, limits))
    return { remaining: fallbacks, skipped: known, limit }
  return {
    remaining: fallbacks.filter((model) => model.provider !== provider),
    skipped: [...known, ...fallbacks.filter((model) => model.provider === provider)],
    limit: "account",
  }
}
