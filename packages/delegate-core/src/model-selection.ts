import {
  fuzzyMatchModel,
  matchFallbackRungOnProvider,
  newestFamilyModelOnProvider,
  normalizeModel,
  parseModelString,
  parseVariantFromModelID,
  transformModelForProvider,
} from "@oh-my-opencode/model-core"

export { transformModelForProvider } from "@oh-my-opencode/model-core"

export type DelegateFallbackEntry = {
  readonly providers: string[]
  readonly model: string
  readonly variant?: string
}

export type DelegateModelResolutionInput = {
  readonly userModel?: string
  readonly userFallbackModels?: readonly string[]
  readonly categoryDefaultModel?: string
  readonly isUserConfiguredCategoryModel?: boolean
  readonly fallbackChain?: readonly DelegateFallbackEntry[]
  /**
   * Let a chain rung match its model on a provider the rung does not list. Off by default: a builtin
   * chain must never route to a provider it does not name, such as a gateway re-publishing the same
   * model (#9146). Only a caller whose rungs come from the user's own selection opts in.
   */
  readonly allowUnlistedProviders?: boolean
  /**
   * Match every rung by its own id only. A chain built from the user's own selection (a pinned model, a
   * user profile rung) names exactly that model, so it never follows its family to a newer member; only
   * omo's builtin chains do (#16240).
   */
  readonly literalRungs?: boolean
  readonly availableModels: ReadonlySet<string>
  readonly systemDefaultModel?: string
}

export type DelegateModelResolutionResult =
  | {
      readonly model: string
      readonly variant?: string
      readonly fallbackEntry?: DelegateFallbackEntry
      readonly matchedFallback?: boolean
    }
  | { readonly skipped: true }
  | undefined

export type DelegateModelResolutionDeps = {
  readonly connectedProviders: readonly string[] | null
  readonly hasProviderModelsCache: boolean
  readonly hasConnectedProvidersCache: boolean
  readonly log?: (message: string, metadata?: Record<string, unknown>) => void
}

function modelIDForProvider(provider: string, model: string): string {
  const prefix = `${provider}/`
  return model.startsWith(prefix) ? model.slice(prefix.length) : model
}

function isExplicitHighModel(model: string): boolean {
  return /(?:^|\/)[^/]+-high$/.test(model)
}

function getExplicitHighBaseModel(model: string): string | null {
  return isExplicitHighModel(model) ? model.replace(/-high$/, "") : null
}

function parseUserFallbackModel(fallbackModel: string):
  | {
      readonly baseModel: string
      readonly providerHint?: string[]
      readonly variant?: string
    }
  | undefined {
  const normalizedFallback = normalizeModel(fallbackModel)
  if (!normalizedFallback) {
    return undefined
  }

  const parsedFullModel = parseModelString(normalizedFallback)
  if (parsedFullModel) {
    return {
      baseModel: `${parsedFullModel.providerID}/${parsedFullModel.modelID}`,
      providerHint: [parsedFullModel.providerID],
      variant: parsedFullModel.variant,
    }
  }

  const parsedModel = parseVariantFromModelID(normalizedFallback)
  if (!parsedModel.modelID) {
    return undefined
  }

  return {
    baseModel: parsedModel.modelID,
    variant: parsedModel.variant,
  }
}

export function resolveModelForDelegateTask(
  input: DelegateModelResolutionInput,
  deps: DelegateModelResolutionDeps,
): DelegateModelResolutionResult {
  const userModel = normalizeModel(input.userModel)
  if (userModel) {
    const parsed = parseUserFallbackModel(userModel)
    const userResult = parsed?.variant ? { model: parsed.baseModel, variant: parsed.variant } : { model: userModel }

    const userFallbackModels = input.userFallbackModels
    if (input.availableModels.size > 0 && userFallbackModels && userFallbackModels.length > 0) {
      const providerHint = parsed?.providerHint
      const primaryMatch = fuzzyMatchModel(userResult.model, new Set(input.availableModels), providerHint)
      if (!primaryMatch) {
        for (const fallbackModel of userFallbackModels) {
          const parsedFallback = parseUserFallbackModel(fallbackModel)
          if (!parsedFallback) continue
          const fbMatch = fuzzyMatchModel(
            parsedFallback.baseModel,
            new Set(input.availableModels),
            parsedFallback.providerHint,
          )
          if (fbMatch) {
            deps.log?.(
              "[resolveModelForDelegateTask] user primary model unreachable; promoting user fallback_models entry",
              {
                userPrimary: userResult.model,
                selectedFallback: fbMatch,
              },
            )
            return {
              model: fbMatch,
              variant: parsedFallback.variant,
              matchedFallback: true,
            }
          }
        }
      }
    }

    return userResult
  }

  const connectedProviders = input.availableModels.size === 0 ? deps.connectedProviders : null

  if (
    input.availableModels.size === 0 &&
    connectedProviders === null &&
    !deps.hasProviderModelsCache &&
    !deps.hasConnectedProvidersCache
  ) {
    return { skipped: true }
  }

  const categoryDefault = normalizeModel(input.categoryDefaultModel)
  const explicitHighBaseModel = categoryDefault ? getExplicitHighBaseModel(categoryDefault) : null
  const explicitHighModel = explicitHighBaseModel ? categoryDefault : undefined
  if (categoryDefault) {
    if (input.isUserConfiguredCategoryModel) {
      deps.log?.("[resolveModelForDelegateTask] using user-configured category model (bypass validation)", {
        categoryDefaultModel: categoryDefault,
      })
      const parsed = parseUserFallbackModel(categoryDefault)
      if (parsed?.variant) {
        return { model: parsed.baseModel, variant: parsed.variant }
      }
      return { model: categoryDefault }
    }

    if (input.availableModels.size === 0) {
      const categoryProvider = categoryDefault.includes("/") ? categoryDefault.split("/")[0] : undefined
      if (!connectedProviders || !categoryProvider || connectedProviders.includes(categoryProvider)) {
        return { model: categoryDefault }
      }

      deps.log?.("[resolveModelForDelegateTask] skipping disconnected category default on cold cache", {
        categoryDefault,
        connectedProviders,
      })
    }

    const parts = categoryDefault.split("/")
    const providerHint = parts.length >= 2 && parts[0] ? [parts[0]] : undefined
    // A builtin category default naming the latest member of its family follows the newest GA member
    // its provider lists (#16240); a user-configured default returned above, untouched.
    const familyMatch = providerHint
      ? newestFamilyModelOnProvider(categoryDefault, providerHint[0], input.availableModels)
      : null
    const match = familyMatch ?? fuzzyMatchModel(categoryDefault, new Set(input.availableModels), providerHint)
    if (match) {
      if (isExplicitHighModel(categoryDefault) && match !== categoryDefault) {
        return { model: categoryDefault }
      }

      return { model: match }
    }
  }

  const userFallbackModels = input.userFallbackModels
  if (userFallbackModels && userFallbackModels.length > 0) {
    if (input.availableModels.size === 0) {
      for (const fallbackModel of userFallbackModels) {
        const parsedFallback = parseUserFallbackModel(fallbackModel)
        if (!parsedFallback) continue

        if (
          connectedProviders &&
          parsedFallback.providerHint &&
          !parsedFallback.providerHint.some((provider) => connectedProviders.includes(provider))
        ) {
          continue
        }

        return { model: parsedFallback.baseModel, variant: parsedFallback.variant, matchedFallback: true }
      }
    } else {
      for (const fallbackModel of userFallbackModels) {
        const parsedFallback = parseUserFallbackModel(fallbackModel)
        if (!parsedFallback) continue

        const match = fuzzyMatchModel(
          parsedFallback.baseModel,
          new Set(input.availableModels),
          parsedFallback.providerHint,
        )
        if (match) {
          return { model: match, variant: parsedFallback.variant, matchedFallback: true }
        }
      }
    }
  }

  const fallbackChain = input.fallbackChain
  if (fallbackChain && fallbackChain.length > 0) {
    if (input.availableModels.size === 0) {
      if (connectedProviders) {
        const connectedSet = new Set(connectedProviders)
        for (const entry of fallbackChain) {
          for (const provider of entry.providers) {
            if (connectedSet.has(provider)) {
              const transformedModelId = transformModelForProvider(provider, modelIDForProvider(provider, entry.model))
              deps.log?.("[resolveModelForDelegateTask] fallback chain resolved via connected provider", {
                provider,
                model: entry.model,
              })
              return {
                model: `${provider}/${transformedModelId}`,
                variant: entry.variant,
                fallbackEntry: entry,
                matchedFallback: true,
              }
            }
          }
        }
        deps.log?.("[resolveModelForDelegateTask] no connected provider found in fallback chain")
      } else {
        const first = fallbackChain[0]
        const provider = first?.providers?.[0]
        if (first && provider) {
          const transformedModelId = transformModelForProvider(provider, first.model)
          return {
            model: `${provider}/${transformedModelId}`,
            variant: first.variant,
            fallbackEntry: first,
            matchedFallback: true,
          }
        }
      }
    } else {
      for (const [entryIndex, entry] of fallbackChain.entries()) {
        for (const provider of entry.providers) {
          const entryModelId = modelIDForProvider(provider, entry.model)
          const transformedModelId = transformModelForProvider(provider, entryModelId)
          // A listed provider may publish the rung id as the chain spells it rather than transformed
          // (kimi-coding/kimi-k3 for a kimi-k3 rung); both spellings stay on this provider.
          const candidateIds = transformedModelId === entryModelId ? [entryModelId] : [transformedModelId, entryModelId]
          const available = new Set(input.availableModels)
          const match =
            input.literalRungs === true
              ? (candidateIds
                  .map((modelId) => fuzzyMatchModel(`${provider}/${modelId}`, available, [provider]))
                  .find((candidate) => candidate !== null) ?? null)
              : matchFallbackRungOnProvider(entry.model, provider, available, candidateIds)
          if (match) {
            if (explicitHighModel && entry.variant === "high" && match === explicitHighBaseModel) {
              return { model: explicitHighModel, fallbackEntry: entry, matchedFallback: true }
            }

            return { model: match, variant: entry.variant, fallbackEntry: entry, matchedFallback: true }
          }
        }

        if (input.allowUnlistedProviders !== true) continue

        const laterRungProviders = new Set(
          fallbackChain
            .slice(entryIndex + 1)
            .filter((candidate) => candidate.model === entry.model)
            .flatMap((candidate) => candidate.providers),
        )
        const crossProviderCandidates = new Set(
          [...input.availableModels].filter((model) => {
            const [provider] = model.split("/")
            return provider !== undefined && !laterRungProviders.has(provider)
          }),
        )
        const crossProviderMatch = fuzzyMatchModel(entry.model, crossProviderCandidates)
        if (crossProviderMatch) {
          if (explicitHighModel && entry.variant === "high" && crossProviderMatch === explicitHighBaseModel) {
            return { model: explicitHighModel, fallbackEntry: entry, matchedFallback: true }
          }

          return { model: crossProviderMatch, variant: entry.variant, fallbackEntry: entry, matchedFallback: true }
        }
      }
    }
  }

  const systemDefaultModel = normalizeModel(input.systemDefaultModel)
  if (systemDefaultModel) {
    return { model: systemDefaultModel }
  }

  return undefined
}
