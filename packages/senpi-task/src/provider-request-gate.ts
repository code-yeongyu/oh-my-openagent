import { allowedProvidersRefusal, disallowedProvider } from "@oh-my-opencode/omo-config-core"
import { isRecord } from "@oh-my-opencode/utils"

import { loadedSenpiBarrel, loadSenpiBarrel } from "./lazy/senpi-barrel"
import { RunnerError } from "./runners/in-process/runner-error"

// senpi's `before_provider_request` runner rethrows an error with this name instead of reporting it and sending the
// request anyway (senpi `ProviderRequestRefusedError`), so the request never leaves the engine.
const PROVIDER_REQUEST_REFUSED = "ProviderRequestRefusedError"

class ProviderRequestRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = PROVIDER_REQUEST_REFUSED
  }
}

/** `task.allowedProviders` is set, but the running engine would send a request a handler refuses (senpi < #8465). */
export class DelegationRefusedEngineCannotEnforce extends Error {
  constructor() {
    super(
      "task.allowedProviders is set in omo.json, but the running senpi engine cannot refuse a provider request, so a " +
        "delegated task could reach a provider outside the list. Delegated tasks are refused until senpi is upgraded " +
        "to a release that includes code-yeongyu/senpi#8465, or until task.allowedProviders is removed.",
    )
    this.name = "DelegationRefusedEngineCannotEnforce"
  }
}

/**
 * Fail closed at child start (omo#10378): with `task.allowedProviders` set, a delegated child starts only on an engine
 * that refuses a provider request a handler throws on. Aborting the turn does not reach every request an older engine
 * sends (a compaction summary runs under its own controller), so such an engine gets no delegated child at all.
 */
export async function refuseChildWhenEngineCannotEnforce(
  allowed: readonly string[] | undefined,
  engineRefuses: () => Promise<boolean> = async () => canRefuseProviderRequests(await loadSenpiBarrel()),
): Promise<void> {
  if (allowed === undefined || (await engineRefuses())) return
  const refusal = new DelegationRefusedEngineCannotEnforce()
  throw new RunnerError({ kind: "model_unavailable", message: refusal.message, cause: refusal })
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
function engineRefusesProviderRequests(): boolean {
  return canRefuseProviderRequests(loadedSenpiBarrel())
}

function canRefuseProviderRequests(engine: object | undefined): boolean {
  return engine !== undefined && typeof Reflect.get(engine, "isProviderRequestRefusal") === "function"
}

// With no abort function the request cannot be stopped here: fail loudly with the typed refusal instead of a silent
// return, so the engine reports it.
function abortTurn(eventCtx: unknown): void {
  const abort = isRecord(eventCtx) ? eventCtx.abort : undefined
  if (typeof abort !== "function") throw new DelegationRefusedEngineCannotEnforce()
  Reflect.apply(abort, eventCtx, ["system"])
}
