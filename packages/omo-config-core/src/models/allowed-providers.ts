/**
 * `task.allowedProviders` (omo#10378): an opt-in delegation allowlist. Unset keeps today's behavior. Set, a task child
 * may run only on a model whose provider - the text before the first `/` of `provider/model[:level]` - is listed; a
 * gateway-style model id such as `opengateway/deepseek/deepseek-v4-pro` routes to `opengateway`, never to `deepseek`.
 * Every other route is refused, a model that names no provider included, since its route cannot be proven.
 */
export const ALLOWED_PROVIDERS_SETTING = "task.allowedProviders"

/** The provider a `provider/model[:level]` reference routes to; "" when it names none. */
export function modelProvider(model: string): string {
  const slash = model.indexOf("/")
  return slash <= 0 ? "" : model.slice(0, slash).trim()
}

/** The provider `model` routes to when the allowlist keeps it out ("" for a model naming none); undefined when allowed. */
export function disallowedProvider(model: string, allowed: readonly string[] | undefined): string | undefined {
  if (allowed === undefined) return undefined
  const provider = modelProvider(model)
  return provider !== "" && allowed.some((entry) => entry.trim() === provider) ? undefined : provider
}

export function isProviderAllowed(model: string, allowed: readonly string[] | undefined): boolean {
  return disallowedProvider(model, allowed) === undefined
}

/** The refusal a caller reports: the disallowed provider, the model and the setting, with what the setting allows. */
export function allowedProvidersRefusal(model: string, allowed: readonly string[]): string {
  const provider = modelProvider(model)
  const listed = allowed.length === 0 ? "no provider" : allowed.map((entry) => `"${entry}"`).join(", ")
  if (model === "")
    return `This task resolved no explicit model, so ${ALLOWED_PROVIDERS_SETTING} in omo.json (allowing ${listed}) cannot prove its provider; the task was refused.`
  return provider === ""
    ? `Model "${model}" names no provider, so ${ALLOWED_PROVIDERS_SETTING} in omo.json (allowing ${listed}) refuses it.`
    : `Provider "${provider}" (model "${model}") is not in ${ALLOWED_PROVIDERS_SETTING} in omo.json (allowing ${listed}); the task was refused.`
}
