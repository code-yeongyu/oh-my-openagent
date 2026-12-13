import type { CreateAgentSessionOptions } from "@code-yeongyu/senpi"
import { ALLOWED_PROVIDERS_SETTING, isProviderAllowed } from "@oh-my-opencode/omo-config-core"
import { isRecord } from "@oh-my-opencode/utils"

import { RunnerError } from "./runners/in-process/runner-error"

/** One entry of a child session's model scope, in senpi's own `scopedModels` shape. */
export type ChildScopedModel = NonNullable<CreateAgentSessionOptions["scopedModels"]>[number]

type AvailableModels = { readonly getAvailable: () => readonly ChildScopedModel["model"][] }

/** `task.allowedProviders` is set, and the parent's registry has no usable model from any listed provider. */
export class ChildModelScopeEmptyError extends Error {
  readonly allowedProviders: readonly string[]

  constructor(allowedProviders: readonly string[]) {
    const listed = allowedProviders.length === 0 ? "no provider" : allowedProviders.map((p) => `"${p}"`).join(", ")
    super(
      `${ALLOWED_PROVIDERS_SETTING} in omo.json (allowing ${listed}) matches no available model, so a delegated ` +
        "child would have no model scope; an empty scope means every model, so the task was refused.",
    )
    this.name = "ChildModelScopeEmptyError"
    this.allowedProviders = allowedProviders
  }
}

/** A child engine did not take the scope it was sent, so the child would pick models outside the list. */
export class ChildModelScopeNotAppliedError extends Error {
  constructor(taskId: string, reason: string) {
    super(
      `task ${taskId}: its model scope from ${ALLOWED_PROVIDERS_SETTING} was not applied (${reason}), so the child ` +
        "could pick a model outside the list; it was not started.",
    )
    this.name = "ChildModelScopeNotAppliedError"
  }
}

/**
 * The model scope a delegated child starts with under omo.json `task.allowedProviders` (omo#10378): every model of the
 * parent's live registry that has credentials and routes to a listed provider. senpi narrows a session's selectors and
 * eval `completion()` smol/slow tiers to this scope (senpi#8621). Unset, the child keeps senpi's own scope (undefined).
 * An empty scope means every model to senpi, so a list that matches nothing fails closed with a typed
 * `model_unavailable` instead of reaching the child as `[]`.
 */
export function childModelScope(
  registry: AvailableModels | undefined,
  allowed: readonly string[] | undefined,
): readonly ChildScopedModel[] | undefined {
  if (allowed === undefined) return undefined
  const scope = (registry?.getAvailable() ?? [])
    .filter((model) => isProviderAllowed(`${model.provider}/${model.id}`, allowed))
    .map((model) => ({ model }))
  if (scope.length > 0) return scope
  const empty = new ChildModelScopeEmptyError(allowed)
  throw new RunnerError({ kind: "model_unavailable", message: empty.message, cause: empty })
}

/** How a runner reaches a child engine's scope: `set_scoped_models`, then the scope its `get_state` reports. */
export type ChildModelScopePort = {
  readonly set: (models: ChildScopedModel[]) => Promise<void>
  readonly read: () => Promise<unknown>
}

/**
 * Hand a child engine its scope and read it back before the child's first prompt. senpi's own client drops a refused
 * `set_scoped_models` silently, so only the scope the engine then reports counts: anything other than exactly the
 * scope sent fails closed with `ChildModelScopeNotAppliedError`.
 */
export async function applyChildModelScope(
  taskId: string,
  scope: readonly ChildScopedModel[],
  port: ChildModelScopePort,
): Promise<void> {
  let reason: string
  try {
    await port.set([...scope])
    const reported = await port.read()
    if (sameModels(reported, scope)) return
    reason = "the child reported a different scope"
  } catch (error) {
    reason = error instanceof Error ? error.message : String(error)
  }
  throw new ChildModelScopeNotAppliedError(taskId, reason)
}

function scopeKeys(entries: readonly unknown[]): Set<string> {
  return new Set(
    entries.map((entry) => {
      const model = isRecord(entry) && isRecord(entry.model) ? entry.model : undefined
      return `${String(model?.provider)}/${String(model?.id)}`
    }),
  )
}

function sameModels(reported: unknown, scope: readonly ChildScopedModel[]): boolean {
  if (!Array.isArray(reported) || reported.length !== scope.length) return false
  const held = scopeKeys(reported)
  return held.size === scope.length && [...scopeKeys(scope)].every((key) => held.has(key))
}
