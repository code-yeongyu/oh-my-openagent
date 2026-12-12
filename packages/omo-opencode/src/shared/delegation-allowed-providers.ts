import { allowedProvidersRefusal, disallowedProvider, isProviderAllowed } from "@oh-my-opencode/omo-config-core"

import type { FallbackModelObject } from "../config/schema/fallback-models"
import { isKnownDelegatedChild, resolveDelegatingParent } from "./delegated-session-links"
import type { DelegatedModelConfig } from "./model-resolution-types"
import type { FallbackEntry } from "./model-requirements"

// omo.json `task.allowedProviders` read at the moment it is needed; the plugin points this at its live config loader.
let readAllowedProviders: () => readonly string[] | undefined = () => undefined

export function setAllowedProvidersReader(reader: () => readonly string[] | undefined): void {
  readAllowedProviders = reader
}

export type AllowedProvidersLoad = {
  readonly allowed: readonly string[] | undefined
  /** A config file could not be read or parsed, so a list it holds is missing from `allowed`. */
  readonly unreadable: boolean
}

/**
 * A reader that keeps the last list that loaded while a config file is unreadable (a half-saved file contributes
 * nothing, which would drop an allowlist it holds). The startup load counts as the first good load when it read every
 * file, so a list it held survives a file broken before the first child request. Before any good load the current read
 * stands, so a config broken from the start does not refuse every delegation of a user who never set the list.
 */
export function lastGoodAllowedProviders(
  startup: AllowedProvidersLoad,
  load: () => AllowedProvidersLoad,
): () => readonly string[] | undefined {
  let lastGood: { readonly allowed: readonly string[] | undefined } | undefined = startup.unreadable
    ? undefined
    : { allowed: startup.allowed }
  return () => {
    const current = load()
    if (current.unreadable) return lastGood === undefined ? current.allowed : lastGood.allowed
    lastGood = { allowed: current.allowed }
    return current.allowed
  }
}

/** With the allowlist set, a model request that names no session cannot be proven a root's, so it is refused. */
export function assertSessionlessDispatchAllowed(): void {
  if (readAllowedProviders() !== undefined)
    throw new Error("task.allowedProviders is set and this model request names no session, so it is refused")
}

export function liveAllowedProviders(): readonly string[] | undefined {
  return readAllowedProviders()
}

/** The live allowlist when the session is a known delegated child, so a fallback is chosen among listed providers. */
export function allowedProvidersForSession(sessionID: string): readonly string[] | undefined {
  return isKnownDelegatedChild(sessionID) ? readAllowedProviders() : undefined
}

/**
 * The one enforcement point (omo#10378): OpenCode runs `chat.params` before every model request of every session, so a
 * delegated child's first prompt, `task_id` continuation, runtime-fallback retry, model-fallback switch and background
 * retry all pass here, and each is held to the list read now. A refusal throws, which fails the request before it is
 * sent. A session whose parent cannot be read is refused too while the allowlist is set. The list is read only for a
 * delegated child (or a session whose parent cannot be read).
 */
export async function assertDispatchAllowed(
  client: Parameters<typeof resolveDelegatingParent>[0],
  dispatch: { readonly sessionID: string; readonly providerID: string; readonly modelID: string },
): Promise<void> {
  // The parent link is cached per session, so a root session's requests stop here without reading the config files.
  const parent = await resolveDelegatingParent(client, dispatch.sessionID).then(
    (link): { readonly ok: true; readonly link: string | null } => ({ ok: true, link }),
    (error: unknown) => ({ ok: false as const, error }),
  )
  if (parent.ok && parent.link === null) return
  const allowed = readAllowedProviders()
  if (allowed === undefined) return
  if (!parent.ok) throw parent.error
  const selector = `${dispatch.providerID}/${dispatch.modelID}`
  if (disallowedProvider(selector, allowed) !== undefined) throw new Error(allowedProvidersRefusal(selector, allowed))
}

export type DelegatedRouteGate =
  | { readonly ok: true; readonly fallbackChain: FallbackEntry[] | undefined }
  | { readonly ok: false; readonly error: string }

/**
 * omo.json `task.allowedProviders` (omo#10378) for a delegated child, fail closed: with the allowlist set, the child's
 * resolved model must name a listed provider - a child with no resolved model would ride an inherited or default
 * route this code cannot prove, so it is refused too - and its fallback chain keeps only listed providers.
 */
export function gateDelegatedRoute(
  model: DelegatedModelConfig | undefined,
  fallbackChain: FallbackEntry[] | undefined,
  allowed: readonly string[] | undefined,
): DelegatedRouteGate {
  if (allowed === undefined) return { ok: true, fallbackChain }
  const selector = model === undefined ? "" : `${model.providerID}/${model.modelID}`
  if (disallowedProvider(selector, allowed) !== undefined)
    return { ok: false, error: allowedProvidersRefusal(selector, allowed) }
  return { ok: true, fallbackChain: allowedFallbackChain(fallbackChain, allowed) }
}

export function allowedFallbackChain(
  fallbackChain: FallbackEntry[] | undefined,
  allowed: readonly string[] | undefined,
): FallbackEntry[] | undefined {
  if (fallbackChain === undefined || allowed === undefined) return fallbackChain
  return fallbackChain.flatMap((entry) => {
    const providers = entry.providers.filter((provider) => isProviderAllowed(`${provider}/${entry.model}`, allowed))
    return providers.length === 0 ? [] : [{ ...entry, providers }]
  })
}

/** Runtime fallback entries (`provider/model` strings or objects) whose provider is listed. */
export function allowedFallbackModels(
  models: (string | FallbackModelObject)[],
  allowed: readonly string[] | undefined,
): (string | FallbackModelObject)[] {
  if (allowed === undefined) return models
  return models.filter((entry) => isProviderAllowed(typeof entry === "string" ? entry : entry.model, allowed))
}
