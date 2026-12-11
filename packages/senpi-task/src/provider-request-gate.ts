import { allowedProvidersRefusal, disallowedProvider } from "@oh-my-opencode/omo-config-core"
import { isRecord } from "@oh-my-opencode/utils"

import { loadedSenpiBarrel } from "./lazy/senpi-barrel"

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
export function refuseUnlistedProviderRequest(
  event: unknown,
  allowed: readonly string[] | undefined,
  eventCtx?: unknown,
  engineRefuses: boolean = engineRefusesProviderRequests(),
): void {
  if (allowed === undefined) return
  const model = isRecord(event) && isRecord(event.model) ? event.model : undefined
  const selector =
    typeof model?.provider === "string" && typeof model.id === "string" ? `${model.provider}/${model.id}` : ""
  if (disallowedProvider(selector, allowed) === undefined) return
  // An engine without the refusal (senpi < code-yeongyu/senpi#8465) reports a handler's throw and sends the request
  // anyway. Aborting the turn first keeps the request from leaving; the throw still names the reason.
  if (!engineRefuses) abortTurn(eventCtx)
  throw new ProviderRequestRefusal(allowedProvidersRefusal(selector, allowed))
}

/** Whether the running engine rethrows a refusal from `before_provider_request` instead of sending the request. */
export function engineRefusesProviderRequests(): boolean {
  const engine = loadedSenpiBarrel()
  return engine !== undefined && typeof Reflect.get(engine, "isProviderRequestRefusal") === "function"
}

function abortTurn(eventCtx: unknown): void {
  const abort = isRecord(eventCtx) ? eventCtx.abort : undefined
  if (typeof abort === "function") Reflect.apply(abort, eventCtx, ["system"])
}
