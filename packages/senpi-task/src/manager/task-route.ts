import type { ResolvedModelRecord } from "../state"
import { readResolvedReasoning } from "../state/resolved-reasoning"

/**
 * The route a started task child runs on (omo#10378), shown when the task starts rather than only in its result: the
 * provider, the model, the reasoning effort, and the gateway - the host of the provider's endpoint - when the live
 * registry knows it.
 */
export type TaskRoute = {
  readonly provider: string
  readonly model: string
  readonly effort?: string
  readonly gateway?: string
}

/** The host a provider's model is served from, from the live registry; undefined when it is not known. */
export type ResolveRouteGateway = (provider: string, modelId: string) => string | undefined

export function taskRoute(
  resolved: ResolvedModelRecord | undefined,
  resolveGateway: ResolveRouteGateway | undefined,
): TaskRoute | undefined {
  if (resolved === undefined) return undefined
  const effort = readResolvedReasoning(resolved)
  const gateway = resolveGateway?.(resolved.provider, resolved.model_id)
  return {
    provider: resolved.provider,
    model: resolved.model_id,
    ...(effort === undefined ? {} : { effort }),
    ...(gateway === undefined ? {} : { gateway }),
  }
}

/** The endpoint host of a registry model (its `baseUrl`), for `ResolveRouteGateway`. */
export function endpointHost(model: unknown): string | undefined {
  if (typeof model !== "object" || model === null) return undefined
  const baseUrl: unknown = Reflect.get(model, "baseUrl")
  if (typeof baseUrl !== "string") return undefined
  try {
    const host = new URL(baseUrl).host
    return host === "" ? undefined : host
  } catch {
    return undefined
  }
}
