import { allowedProvidersRefusal, disallowedProvider } from "@oh-my-opencode/omo-config-core"
import { isRecord } from "@oh-my-opencode/utils"

// senpi's `before_provider_request` runner rethrows an error with this name instead of reporting it and sending the
// request anyway (senpi `ProviderRequestRefusedError`), so the request never leaves the engine.
const PROVIDER_REQUEST_REFUSED = "ProviderRequestRefusedError"

class ProviderRequestRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = PROVIDER_REQUEST_REFUSED
  }
}

/**
 * omo.json `task.allowedProviders` (omo#10378) at the final dispatch point of a delegated child: every provider request
 * its session sends - a prompt, a `task_send` follow-up, a retry, an in-session fallback, a compaction call - passes
 * here with the list read at that moment. A request to an unlisted provider, or one whose model the engine did not
 * name, is refused before it leaves.
 */
export function refuseUnlistedProviderRequest(event: unknown, allowed: readonly string[] | undefined): void {
  if (allowed === undefined) return
  const model = isRecord(event) && isRecord(event.model) ? event.model : undefined
  const selector =
    typeof model?.provider === "string" && typeof model.id === "string" ? `${model.provider}/${model.id}` : ""
  if (disallowedProvider(selector, allowed) !== undefined)
    throw new ProviderRequestRefusal(allowedProvidersRefusal(selector, allowed))
}
