import { allowedProvidersRefusal, disallowedProvider } from "@oh-my-opencode/omo-config-core"
import { isRecord } from "@oh-my-opencode/utils"

import { loadedSenpiBarrel, loadSenpiBarrel } from "./lazy/senpi-barrel"
import { RunnerError } from "./runners/in-process/runner-error"

// senpi's `before_provider_request` runner rethrows an error with this name instead of reporting it and sending the
// request anyway (senpi `ProviderRequestRefusedError`), so the request never leaves the engine.
const PROVIDER_REQUEST_REFUSED = "ProviderRequestRefusedError"

/** Whether the running engine refuses a provider request a `before_provider_request` handler throws on (senpi#8465). */
export type EngineRefusalProbe = () => boolean

class ProviderRequestRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = PROVIDER_REQUEST_REFUSED
  }
}

/** `task.allowedProviders` is set, but the running engine would send a request a handler refuses (senpi < #8465). */
class DelegationRefusedEngineCannotEnforce extends Error {
  constructor() {
    super(
      "task.allowedProviders is set in omo.json, but the running senpi engine cannot refuse a provider request, so a " +
        "delegated task could reach a provider outside the list. Delegated tasks are refused until senpi is upgraded " +
        "to a release that includes code-yeongyu/senpi#8465, or until task.allowedProviders is removed.",
    )
    this.name = "DelegationRefusedEngineCannotEnforce"
  }
}

/** The running engine's answer, read from the barrel this process already loaded. */
function engineRefusesProviderRequests(): boolean {
  const engine = loadedSenpiBarrel()
  return engine !== undefined && typeof Reflect.get(engine, "isProviderRequestRefusal") === "function"
}

/**
 * Fail closed at child start (omo#10378): with `task.allowedProviders` set, a delegated child starts only on an engine
 * that refuses a provider request a handler throws on. Aborting the turn does not reach every request an older engine
 * sends (a compaction summary runs under its own controller), so such an engine gets no delegated child at all.
 */
export async function refuseChildWhenEngineCannotEnforce(
  allowed: readonly string[] | undefined,
  engineRefuses?: EngineRefusalProbe,
): Promise<void> {
  if (allowed === undefined) return
  if (engineRefuses === undefined) await loadSenpiBarrel()
  if ((engineRefuses ?? engineRefusesProviderRequests)()) return
  const refusal = new DelegationRefusedEngineCannotEnforce()
  throw new RunnerError({ kind: "model_unavailable", message: refusal.message, cause: refusal })
}

/**
 * omo.json `task.allowedProviders` (omo#10378) at the final dispatch point of a delegated child: every provider request
 * its session sends - a prompt, a `task_send` follow-up, a retry, an in-session fallback, a compaction call - passes
 * here with the list read at that moment. On an engine that refuses a request a handler throws on, a request to an
 * unlisted provider, or one whose model the engine did not name, is refused before it leaves. On one that would send
 * it anyway, the list cannot be held per request, so - as at child start - every request is refused: the turn is
 * aborted first (when the context can abort it) and the typed engine refusal is thrown.
 */
export function refuseUnlistedProviderRequest(
  event: unknown,
  allowed: readonly string[] | undefined,
  eventCtx?: unknown,
  engineRefuses: EngineRefusalProbe = engineRefusesProviderRequests,
): void {
  if (allowed === undefined) return
  if (!engineRefuses()) {
    abortTurn(eventCtx)
    throw new DelegationRefusedEngineCannotEnforce()
  }
  const model = isRecord(event) && isRecord(event.model) ? event.model : undefined
  const selector =
    typeof model?.provider === "string" && typeof model.id === "string" ? `${model.provider}/${model.id}` : ""
  if (disallowedProvider(selector, allowed) === undefined) return
  throw new ProviderRequestRefusal(allowedProvidersRefusal(selector, allowed))
}

/**
 * `session_before_compact` for a delegated child: a compaction summary runs under its own controller, which aborting
 * the turn cannot reach, so on an engine that would send a refused request anyway the compaction is cancelled. On an
 * engine that refuses, the summary request passes `refuseUnlistedProviderRequest` like any other.
 */
export function refuseCompactionWhenEngineCannotEnforce(
  allowed: readonly string[] | undefined,
  engineRefuses: EngineRefusalProbe = engineRefusesProviderRequests,
): { readonly cancel: true } | undefined {
  return allowed === undefined || engineRefuses() ? undefined : { cancel: true }
}

/**
 * A process launch under `task.allowedProviders` (omo#10378, LEAD read of #16403 F2): its model must be on the list. The
 * planner already refuses an unlisted model at spawn, but a respawn or a record replayed after the list narrowed reaches
 * the launch directly, and a child without the omo extension has no gate of its own to catch the first request.
 */
export function refuseLaunchOutsideAllowedProviders(
  model: string | undefined,
  allowed: readonly string[] | undefined,
): void {
  if (allowed === undefined || model === undefined || model.length === 0) return
  if (disallowedProvider(model, allowed) === undefined) return
  const refusal = new ProviderRequestRefusal(allowedProvidersRefusal(model, allowed))
  throw new RunnerError({ kind: "model_unavailable", message: refusal.message, cause: refusal })
}

/** A DAG-owned child on the per-child runner loads no omo extension, so nothing gates its provider requests. */
class DagChildUngated extends Error {
  constructor() {
    super(
      "task.allowedProviders is set in omo.json, and this DAG node would run as its own process without the omo " +
        "extension, so nothing could hold its provider requests to the list. It is refused; run it on the task host " +
        '(task.process_runner: "host") or remove task.allowedProviders.',
    )
    this.name = "DagChildUngated"
  }
}

export function refuseUngatedDagChild(dagOwned: boolean, allowed: readonly string[] | undefined): void {
  if (allowed === undefined || !dagOwned) return
  const refusal = new DagChildUngated()
  throw new RunnerError({ kind: "model_unavailable", message: refusal.message, cause: refusal })
}

function abortTurn(eventCtx: unknown): void {
  const abort = isRecord(eventCtx) ? eventCtx.abort : undefined
  if (typeof abort === "function") Reflect.apply(abort, eventCtx, ["system"])
}
