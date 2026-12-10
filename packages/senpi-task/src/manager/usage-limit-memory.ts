import type { ResolvedModelRecord } from "../state"
import { usageLimitScope } from "./credential-failure"

/** How long a spent limit is remembered when the provider states no reset time. */
export const LIMIT_MEMORY_DEFAULT_MS = 60 * 60_000
/** How long the one same-provider probe rung may stay silent before its provider counts as spent. */
export const LIMIT_PROBE_TIMEOUT_MS = 60_000
/** Routing evidence from a silent probe expires quickly, not at the original reset. */
export const LIMIT_PROBE_FAILURE_MEMORY_MS = 30 * 60_000

const RESETS_AT = /\bresets?\s+(?:at\s+)?(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)/i
const FAMILY = /opus|sonnet|haiku|fable|mythos/i

/** Rungs whose limit is shared: a named Claude family, otherwise the model itself. */
function modelFamily(modelId: string): string {
  return FAMILY.exec(modelId)?.[0].toLowerCase() ?? modelId
}

export type UsageLimitProbe = {
  readonly provider: string
  readonly message: string
  readonly until: number
  readonly epoch?: number
}

/**
 * Usage-limit verdicts the task manager has already paid for, shared by every child it runs (#11383): a provider
 * whose account is spent and a model family whose own limit is spent, each until its stated reset (`Resets at
 * <ISO>`) or LIMIT_MEMORY_DEFAULT_MS. A later child skips them instead of re-probing the family or re-discovering
 * the account limit. `probe` marks a task whose ambiguous limit hopped onto a same-provider rung: a limit or the probe
 * timeout on that rung confirms the provider's account limit, while a transient error with no limit signal (a 5xx, a
 * dropped connection) proves nothing and is not remembered (#12454). A probe belongs to the run
 * it was begun for: when both the probe and the caller name a run epoch, every read, settle and end addresses only
 * that run's probe, so a late callback of an ended run never touches a newer one; a side that names no epoch addresses
 * the task's probe whatever its run. A probe is forgotten LIMIT_MEMORY_DEFAULT_MS after it began.
 */
export type UsageLimitMemory = {
  readonly accountSpent: (provider: string) => boolean
  readonly familySpent: (provider: string, modelId: string) => boolean
  readonly spentReason: (provider: string, modelId: string) => string | undefined
  readonly settle: (
    taskId: string,
    provider: string,
    modelId: string,
    message: string,
    probeTimedOut?: boolean,
    epoch?: number,
  ) => void
  readonly beginProbe: (taskId: string, provider: string, message: string, epoch?: number) => void
  readonly probeOf: (taskId: string, epoch?: number) => UsageLimitProbe | undefined
  readonly endProbe: (taskId: string, epoch?: number) => void
}

export function createUsageLimitMemory(now: () => number): UsageLimitMemory {
  const spent = new Map<string, { readonly until: number; readonly message: string }>()
  const probes = new Map<string, UsageLimitProbe>()
  const until = (message: string): number => {
    const reset = Date.parse(RESETS_AT.exec(message)?.[1] ?? "")
    return Number.isFinite(reset) ? reset : now() + LIMIT_MEMORY_DEFAULT_MS
  }
  const live = (key: string): string | undefined => {
    const entry = spent.get(key)
    return entry !== undefined && entry.until > now() ? entry.message : undefined
  }
  const spentReason = (provider: string, modelId: string): string | undefined =>
    live(provider) ?? live(`${provider}/${modelFamily(modelId)}`)
  const probeOf = (taskId: string, epoch?: number): UsageLimitProbe | undefined => {
    const probe = probes.get(taskId)
    if (probe === undefined) return undefined
    if (probe.until <= now()) {
      probes.delete(taskId)
      return undefined
    }
    return epoch === undefined || probe.epoch === undefined || probe.epoch === epoch ? probe : undefined
  }
  const endProbe = (taskId: string, epoch?: number): void => {
    if (probeOf(taskId, epoch) !== undefined) probes.delete(taskId)
  }
  return {
    accountSpent: (provider) => live(provider) !== undefined,
    familySpent: (provider, modelId) => spentReason(provider, modelId) !== undefined,
    spentReason,
    settle: (taskId, provider, modelId, message, probeTimedOut = false, epoch) => {
      const probe = probeOf(taskId, epoch)
      endProbe(taskId, epoch)
      const scope = usageLimitScope(message)
      const probing = probe?.provider === provider
      if (probing && probeTimedOut) {
        spent.set(provider, { until: now() + LIMIT_PROBE_FAILURE_MEMORY_MS, message })
      } else if (scope === "account" || (probing && scope !== undefined)) {
        spent.set(provider, { until: until(message), message })
      } else if (scope !== undefined) {
        spent.set(`${provider}/${modelFamily(modelId)}`, { until: until(message), message })
      }
    },
    beginProbe: (taskId, provider, message, epoch) => {
      probes.set(taskId, {
        provider,
        message,
        until: now() + LIMIT_MEMORY_DEFAULT_MS,
        ...(epoch === undefined ? {} : { epoch }),
      })
    },
    probeOf,
    endProbe,
  }
}

/**
 * A new child never starts on a rung whose limit an earlier child already found spent: every spent rung, primary or
 * fallback, leaves the plan, so it starts on the first rung the memory clears and only cleared rungs can take spill
 * capacity; when every rung is spent it is refused with the remembered reason (#11383). A plan with no spent rung is
 * returned as the same object.
 */
export function routeAroundSpentLimits<
  Plan extends {
    readonly model: string
    readonly resolved_model?: ResolvedModelRecord
    readonly fallback_models?: readonly ResolvedModelRecord[]
  },
>(plan: Plan, limits: UsageLimitMemory): { readonly plan: Plan } | { readonly spent: string } {
  const fallbacks = plan.fallback_models ?? []
  const usable = fallbacks.filter((rung) => !limits.familySpent(rung.provider, rung.model_id))
  const primary = plan.resolved_model
  const reason = primary === undefined ? undefined : limits.spentReason(primary.provider, primary.model_id)
  if (reason === undefined)
    return { plan: usable.length === fallbacks.length ? plan : { ...plan, fallback_models: usable } }
  const [next, ...rest] = usable
  if (next === undefined) return { spent: reason }
  return { plan: { ...plan, model: next.display, resolved_model: next, fallback_models: rest } }
}
