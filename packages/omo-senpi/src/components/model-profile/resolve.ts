import { resolveModelForDelegateTask, type DelegateFallbackEntry } from "@oh-my-opencode/delegate-core"
import { splitReasoningSuffix } from "@oh-my-opencode/model-core"
import type { OmoFallbackModelObject, OmoModelProfile } from "@oh-my-opencode/omo-config-core"
import { splitModelDecorators } from "@oh-my-opencode/senpi-task/model-decorators"

import { BUILTIN_MODEL_PROFILES } from "./builtin-profiles"
import type { DeclaredModelProvider } from "./custom-providers"

export type ModelProfileSource = "builtin" | "user" | "pin"

export type ModelProfileSummary = {
  readonly id: string
  readonly displayName: string
  readonly caution?: string
  readonly source: ModelProfileSource
  readonly family?: "daily" | "geeky"
  readonly tier?: "normal" | "heavy"
}

/** One rung of a profile chain, after builtin entries and user config entries are unified. */
export type ModelProfileRung = {
  readonly providers: readonly string[]
  readonly model: string
  readonly reasoning?: string
}

export type ModelProfileDefinition = {
  readonly profile: ModelProfileSummary
  readonly models: readonly ModelProfileRung[]
}

export type ResolveModelProfileInput = {
  /** `omo.json` `model_profiles`, already catalog-expanded by `resolveModelReferences`. */
  readonly profiles?: Readonly<Record<string, OmoModelProfile>> | undefined
  /** `omo.json` `model_profile`: either a profile id or a literal `provider/model` pin. */
  readonly active: string
  /** The flat `provider/id` list the live senpi registry reports. */
  readonly availableModels: readonly string[]
  /** `customModelProviders`: models.json providers with their declared model ids, in declaration order. */
  readonly customProviders?: readonly DeclaredModelProvider[]
}

export type ModelProfileResolution =
  | {
      readonly kind: "resolved"
      readonly profile: ModelProfileSummary
      readonly provider: string
      readonly modelId: string
      readonly reasoning?: string
      readonly skipped: readonly string[]
    }
  | { readonly kind: "unavailable"; readonly profile: ModelProfileSummary; readonly chain: readonly string[] }
  | { readonly kind: "empty"; readonly profile: ModelProfileSummary }
  | { readonly kind: "unknown"; readonly name: string; readonly known: readonly string[]; readonly message: string }

type RungMatch = {
  readonly provider: string
  readonly modelId: string
  readonly reasoning?: string
}

function builtinRung(entry: DelegateFallbackEntry): ModelProfileRung {
  return {
    providers: entry.providers,
    model: entry.model,
    ...(entry.variant !== undefined ? { reasoning: entry.variant } : {}),
  }
}

// A user chain entry is either a string - `provider/model`, a bare model id, either one optionally
// carrying the canonical `:<reasoning>` suffix omo.json normalizes to - or the
// `{ model, reasoning }` object form. A bare id leaves `providers` EMPTY on purpose: the matcher
// then accepts that model from whichever provider the registry serves it through, which is exactly
// what a user who named no provider asked for.
//
// A model's own name can carry a colon too (`ollama/deepseek-v4.1-flash:1214`, `x/model:max`): a name
// the registry lists as written stays whole, and off any other only a known reasoning level is cut (#17742).
function userRung(entry: string | OmoFallbackModelObject, availableModels: ReadonlySet<string>): ModelProfileRung {
  const raw = typeof entry === "string" ? entry.trim() : entry.model.trim()
  const { base: selector, level } = isListedName(raw, availableModels)
    ? { base: raw, level: undefined }
    : splitDecorators(raw)
  const reasoning = (typeof entry === "string" ? undefined : entry.reasoning) ?? level

  const separatorIndex = selector.indexOf("/")
  const scoped = separatorIndex > 0 && separatorIndex < selector.length - 1
  return {
    providers: scoped ? [selector.slice(0, separatorIndex)] : [],
    model: scoped ? selector.slice(separatorIndex + 1) : selector,
    ...(reasoning !== undefined && reasoning.length > 0 ? { reasoning } : {}),
  }
}

/** A service tier (`:priority`) is no part of the name either; a session's profile does not set one. */
function splitDecorators(name: string): { readonly base: string; readonly level?: string | undefined } {
  const { base, thinkingLevel, serviceTier } = splitModelDecorators(name)
  return serviceTier === undefined
    ? splitReasoningSuffix(name, { allowMaxSuffix: true })
    : { base, level: thinkingLevel }
}

function isListedName(name: string, availableModels: ReadonlySet<string>): boolean {
  if (name.includes("/")) return availableModels.has(name)
  return [...availableModels].some((slug) => slug.slice(slug.indexOf("/") + 1) === name)
}

/**
 * The builtin table overlaid with `omo.json` `model_profiles`. A user entry replaces a builtin of
 * the same name WHOLESALE - no per-field merge, so a label-only override does not inherit the
 * builtin chain and is reported as `empty` rather than silently running builtin models under a
 * user's label.
 */
export function mergeModelProfiles(
  profiles: Readonly<Record<string, OmoModelProfile>> | undefined,
  availableModels: ReadonlySet<string>,
): Readonly<Record<string, ModelProfileDefinition>> {
  const merged = new Map<string, ModelProfileDefinition>()
  for (const [id, builtin] of Object.entries(BUILTIN_MODEL_PROFILES)) {
    merged.set(id, {
      profile: {
        id,
        displayName: builtin.displayName,
        ...(builtin.caution !== undefined ? { caution: builtin.caution } : {}),
        source: "builtin",
        ...(builtin.family !== undefined ? { family: builtin.family } : {}),
        ...(builtin.tier !== undefined ? { tier: builtin.tier } : {}),
      },
      models: builtin.models.map(builtinRung),
    })
  }
  for (const [id, entry] of Object.entries(profiles ?? {})) {
    const replaced = merged.get(id)?.profile
    const family = entry.family ?? replaced?.family
    const tier = entry.tier ?? replaced?.tier
    const caution = entry.caution ?? replaced?.caution
    merged.set(id, {
      profile: {
        id,
        // A customized builtin lane keeps its lane name unless the entry renames it.
        displayName: entry.display_name ?? replaced?.displayName ?? id,
        ...(caution !== undefined ? { caution } : {}),
        source: "user",
        ...(family !== undefined ? { family } : {}),
        ...(tier !== undefined ? { tier } : {}),
      },
      models: (entry.models ?? []).map((model) => userRung(model, availableModels)),
    })
  }
  // fromEntries defines own data properties, so a `__proto__` key in a config file stays inert data.
  return Object.fromEntries(merged)
}

function formatRung(rung: ModelProfileRung): string {
  const provider = rung.providers[0]
  return provider === undefined ? rung.model : `${provider}/${rung.model}`
}

function unknownProfileMessage(name: string, known: readonly string[]): string {
  return `model_profile "${name}" is not defined; known profiles: ${known.join(", ")}`
}

// The rung walk delegates to the SAME matcher category chains use
// (`packages/delegate-core/src/model-selection.ts`, via `senpi-task/src/category/resolver.ts`), one
// rung at a time, so a profile and a category can never disagree on provider spelling or on which
// registry id counts as "that model". The deps pin it to the availability branch: an empty registry
// is answered here, above, instead of letting the cold-cache branch guess a provider. A rung that
// lists providers is served only by them, so a builtin lane never lands the session on a gateway's
// copy of its model (#9146); only a user's bare model id, which names no provider, matches anywhere.
// Only a builtin rung follows its family to the newest member the registry lists (#16240): a pin or a
// user rung names exactly the model the user chose.
function matchRung(
  rung: ModelProfileRung,
  availableModels: ReadonlySet<string>,
  source: ModelProfileSummary["source"],
): RungMatch | undefined {
  const selection = resolveModelForDelegateTask(
    {
      fallbackChain: [{ providers: [...rung.providers], model: rung.model }],
      allowUnlistedProviders: rung.providers.length === 0,
      literalRungs: source !== "builtin",
      availableModels,
    },
    { connectedProviders: null, hasProviderModelsCache: true, hasConnectedProvidersCache: true },
  )
  if (selection === undefined || !("model" in selection)) return undefined

  const separatorIndex = selection.model.indexOf("/")
  if (separatorIndex <= 0 || separatorIndex === selection.model.length - 1) return undefined
  return {
    provider: selection.model.slice(0, separatorIndex),
    modelId: selection.model.slice(separatorIndex + 1),
    ...(rung.reasoning !== undefined ? { reasoning: rung.reasoning } : {}),
  }
}

function matchScopedUserRung(rung: ModelProfileRung, availableModels: ReadonlySet<string>): RungMatch | undefined {
  for (const provider of rung.providers) {
    if (!availableModels.has(`${provider}/${rung.model}`)) continue
    return {
      provider,
      modelId: rung.model,
      ...(rung.reasoning !== undefined ? { reasoning: rung.reasoning } : {}),
    }
  }
  return undefined
}

// A builtin rung falls back to a provider the user declared in models.json only on a model id the
// user declared for it, served as the exact `<provider>/<model id>`: a gateway's re-published copy
// carries a vendor-prefixed id, an undeclared provider is not in the list, and a built-in catalog
// extended with other models does not serve this one, so #9146 still holds.
function matchCustomProvider(
  rung: ModelProfileRung,
  availableModels: ReadonlySet<string>,
  customProviders: readonly DeclaredModelProvider[],
): RungMatch | undefined {
  const declared = customProviders
    .filter(({ provider, modelIds }) => !rung.providers.includes(provider) && modelIds.includes(rung.model))
    .map(({ provider }) => provider)
  return matchScopedUserRung({ ...rung, providers: declared }, availableModels)
}

function matchProfileRung(
  rung: ModelProfileRung,
  availableModels: ReadonlySet<string>,
  definition: ModelProfileDefinition,
  customProviders: readonly DeclaredModelProvider[],
): RungMatch | undefined {
  if (definition.profile.source === "user" && rung.providers.length > 0) {
    return matchScopedUserRung(rung, availableModels)
  }
  const listed = matchRung(rung, availableModels, definition.profile.source)
  if (listed !== undefined || definition.profile.source !== "builtin") return listed
  return matchCustomProvider(rung, availableModels, customProviders)
}

/**
 * Resolve the active `model_profile` against the live registry listing.
 *
 * Pure by construction: `availableModels` is the flat `provider/id` list, so the same call is unit
 * testable and the session-start component (`index.ts`) owns every side effect. This function is
 * the ONLY producer of the unknown-profile message.
 */
export function resolveModelProfile(input: ResolveModelProfileInput): ModelProfileResolution {
  const active = input.active.trim()
  const availableModels: ReadonlySet<string> = new Set(input.availableModels)

  // A value carrying a slash IS the pin: the tier and the pin share one key, so no second source of
  // truth exists and `settings.json` is never consulted for "the user pinned a model".
  if (active.includes("/")) {
    const profile: ModelProfileSummary = { id: active, displayName: active, source: "pin" }
    const match =
      availableModels.size === 0
        ? undefined
        : matchRung(userRung(active, availableModels), availableModels, profile.source)
    return match === undefined
      ? { kind: "unavailable", profile, chain: [active] }
      : { kind: "resolved", profile, ...match, skipped: [] }
  }

  const profiles = mergeModelProfiles(input.profiles, availableModels)
  const definition = Object.hasOwn(profiles, active) ? profiles[active] : undefined
  if (definition === undefined) {
    const known = Object.keys(profiles).sort()
    return { kind: "unknown", name: active, known, message: unknownProfileMessage(active, known) }
  }
  if (definition.models.length === 0) {
    return { kind: "empty", profile: definition.profile }
  }

  const skipped: string[] = []
  if (availableModels.size > 0) {
    for (const rung of definition.models) {
      const match = matchProfileRung(rung, availableModels, definition, input.customProviders ?? [])
      if (match !== undefined) {
        return { kind: "resolved", profile: definition.profile, ...match, skipped }
      }
      skipped.push(formatRung(rung))
    }
  }
  return { kind: "unavailable", profile: definition.profile, chain: definition.models.map(formatRung) }
}

/** Resolve each profile rung in preference order, keeping a named head even without a connected provider. */
export function resolveModelProfileRoute(input: ResolveModelProfileInput): RungMatch[] {
  const catalog = new Set(input.availableModels)
  const profiles = mergeModelProfiles(input.profiles, catalog)
  if (!Object.hasOwn(profiles, input.active)) return []
  const definition = profiles[input.active]
  return definition.models.flatMap((rung) => {
    if (rung.providers.length === 0) {
      const match = matchProfileRung(rung, catalog, definition, input.customProviders ?? [])
      return match === undefined ? [] : [match]
    }
    const declared = definition.profile.source === "builtin"
      ? (input.customProviders ?? []).filter(({ modelIds }) => modelIds.includes(rung.model)).map(({ provider }) => provider)
      : []
    return [...new Set([...rung.providers, ...declared])].map((provider) =>
      matchProfileRung({ ...rung, providers: [provider] }, catalog, definition, []) ??
        { provider, modelId: rung.model, reasoning: rung.reasoning },
    )
  })
}
