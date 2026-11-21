import { describe, expect, test } from "bun:test"
import { LATEST_MODEL_BY_FAMILY } from "@oh-my-opencode/model-core/latest-models"
import {
  resolveModelForDelegateTask,
  type DelegateFallbackEntry,
  type DelegateModelResolutionDeps,
} from "./model-selection"

const noCacheDeps: DelegateModelResolutionDeps = {
  connectedProviders: null,
  hasProviderModelsCache: false,
  hasConnectedProvidersCache: false,
}

const nativeSolEntry: DelegateFallbackEntry = {
  providers: ["openai", "vercel"],
  model: "gpt-5.6-sol",
  variant: "xhigh",
}
const copilotSolEntry: DelegateFallbackEntry = {
  providers: ["github-copilot"],
  model: "gpt-5.6-sol",
  variant: "high",
}
const legacyGptEntry: DelegateFallbackEntry = {
  providers: ["openai", "github-copilot", "opencode", "vercel"],
  model: "gpt-5.5",
  variant: "xhigh",
}
const gpt56SolFallbackChain = [nativeSolEntry, copilotSolEntry, legacyGptEntry]

describe("resolveModelForDelegateTask", () => {
  test("#given no provider cache exists #when no user override is configured #then returns skipped sentinel", () => {
    const result = resolveModelForDelegateTask(
      {
        availableModels: new Set(),
        categoryDefaultModel: "openai/gpt-5.4",
      },
      noCacheDeps,
    )

    expect(result).toEqual({ skipped: true })
  })

  test("#given user primary is unreachable #when fallback_models has a reachable model #then promotes fallback with variant", () => {
    const result = resolveModelForDelegateTask(
      {
        userModel: "quotio/claude-haiku-4-5-unavailable",
        userFallbackModels: ["openai/gpt-5.4 high"],
        availableModels: new Set(["openai/gpt-5.4-preview"]),
      },
      noCacheDeps,
    )

    expect(result).toEqual({
      model: "openai/gpt-5.4-preview",
      variant: "high",
      matchedFallback: true,
    })
  })

  test("#given connected providers cache #when fallback chain starts disconnected #then selects first connected provider", () => {
    const result = resolveModelForDelegateTask(
      {
        availableModels: new Set(),
        fallbackChain: [
          { providers: ["anthropic"], model: "claude-sonnet-4-6" },
          { providers: ["openai"], model: "gpt-5.4", variant: "medium" },
        ],
      },
      {
        connectedProviders: ["openai"],
        hasProviderModelsCache: true,
        hasConnectedProvidersCache: true,
      },
    )

    expect(result).toEqual({
      model: "openai/gpt-5.4",
      variant: "medium",
      fallbackEntry: { providers: ["openai"], model: "gpt-5.4", variant: "medium" },
      matchedFallback: true,
    })
  })

  test("#given only transformed Vercel GPT-5.6 Sol #when fallback resolves #then Vercel keeps the native xhigh rung", () => {
    const result = resolveModelForDelegateTask(
      {
        availableModels: new Set(["vercel/openai/gpt-5.6-sol"]),
        fallbackChain: gpt56SolFallbackChain,
        systemDefaultModel: "system/default",
      },
      noCacheDeps,
    )

    expect(result).toEqual({
      model: "vercel/openai/gpt-5.6-sol",
      variant: "xhigh",
      fallbackEntry: nativeSolEntry,
      matchedFallback: true,
    })
  })

  test("#given transformed Vercel and Copilot GPT-5.6 Sol #when fallback resolves #then Vercel xhigh wins", () => {
    const result = resolveModelForDelegateTask(
      {
        availableModels: new Set(["github-copilot/gpt-5.6-sol", "vercel/openai/gpt-5.6-sol"]),
        fallbackChain: gpt56SolFallbackChain,
      },
      noCacheDeps,
    )

    expect(result).toEqual({
      model: "vercel/openai/gpt-5.6-sol",
      variant: "xhigh",
      fallbackEntry: nativeSolEntry,
      matchedFallback: true,
    })
  })

  test("#given only Copilot GPT-5.6 Sol #when fallback resolves #then the dedicated high rung wins", () => {
    const result = resolveModelForDelegateTask(
      {
        availableModels: new Set(["github-copilot/gpt-5.6-sol"]),
        fallbackChain: gpt56SolFallbackChain,
      },
      noCacheDeps,
    )

    expect(result).toEqual({
      model: "github-copilot/gpt-5.6-sol",
      variant: "high",
      fallbackEntry: copilotSolEntry,
      matchedFallback: true,
    })
  })

  test("#given GPT-5.6 is unavailable #when Copilot GPT-5.5 exists #then the legacy fallback remains", () => {
    const result = resolveModelForDelegateTask(
      {
        availableModels: new Set(["github-copilot/gpt-5.5"]),
        fallbackChain: gpt56SolFallbackChain,
      },
      noCacheDeps,
    )

    expect(result).toEqual({
      model: "github-copilot/gpt-5.5",
      variant: "xhigh",
      fallbackEntry: legacyGptEntry,
      matchedFallback: true,
    })
  })

  test("#given a fallback model exists only through an unlisted provider #when fallback resolves #then nothing is selected", () => {
    const result = resolveModelForDelegateTask(
      {
        availableModels: new Set(["custom-provider/gpt-5.5"]),
        fallbackChain: [{ providers: ["openai"], model: "gpt-5.5", variant: "high" }],
      },
      noCacheDeps,
    )

    expect(result).toBeUndefined()
  })

  test("#given the caller opts into unlisted providers #when only an unlisted provider serves the model #then it is selected", () => {
    const fallbackEntry = { providers: ["openai"], model: "gpt-5.5", variant: "high" }
    const result = resolveModelForDelegateTask(
      {
        availableModels: new Set(["custom-provider/gpt-5.5"]),
        fallbackChain: [fallbackEntry],
        allowUnlistedProviders: true,
      },
      noCacheDeps,
    )

    expect(result).toEqual({
      model: "custom-provider/gpt-5.5",
      variant: "high",
      fallbackEntry,
      matchedFallback: true,
    })
  })

  test("#given a gateway re-publishes every rung model #when no listed provider is connected #then nothing is selected", () => {
    const claudeProviders = ["anthropic-subscription", "anthropic", "anthropic-api", "github-copilot", "opencode"]
    const result = resolveModelForDelegateTask(
      {
        availableModels: new Set(["openrouter/anthropic/claude-opus-5.5", "opengateway/anthropic/claude-fable-5-1"]),
        fallbackChain: [
          { providers: claudeProviders, model: "claude-fable-5-1", variant: "max" },
          { providers: claudeProviders, model: "claude-opus-5-5", variant: "max" },
        ],
      },
      noCacheDeps,
    )

    expect(result).toBeUndefined()
  })

  test("#given a listed provider publishes the rung id untransformed #when fallback resolves #then it still matches on that provider", () => {
    const fallbackEntry = { providers: ["kimi-coding"], model: "kimi-k3", variant: "max" }
    const result = resolveModelForDelegateTask(
      {
        availableModels: new Set(["kimi-coding/kimi-k3"]),
        fallbackChain: [fallbackEntry],
      },
      noCacheDeps,
    )

    expect(result).toEqual({ model: "kimi-coding/kimi-k3", variant: "max", fallbackEntry, matchedFallback: true })
  })

  test("#given an unlisted provider and a later-rung provider expose the same model #when fallback resolves #then the listed later rung wins", () => {
    const result = resolveModelForDelegateTask(
      {
        availableModels: new Set(["long-custom-provider/gpt-5.6-sol", "github-copilot/gpt-5.6-sol"]),
        fallbackChain: gpt56SolFallbackChain,
      },
      noCacheDeps,
    )

    expect(result).toEqual({
      model: "github-copilot/gpt-5.6-sol",
      variant: "high",
      fallbackEntry: copilotSolEntry,
      matchedFallback: true,
    })
  })

  // Senpi categories and model profiles resolve through this walker, so family rungs (#16240) must
  // follow the registry here too, on the rung's listed provider only (#9146).
  test("#given a family rung and a newer GA member on a listed provider #when fallback resolves #then the newest member wins", () => {
    const fallbackEntry: DelegateFallbackEntry = { providers: ["anthropic"], model: LATEST_MODEL_BY_FAMILY.claudeOpus }
    const result = resolveModelForDelegateTask(
      {
        availableModels: new Set([
          `anthropic/${LATEST_MODEL_BY_FAMILY.claudeOpus}`,
          "anthropic/claude-opus-5-6",
          "anthropic/claude-opus-6-preview",
          "openrouter/claude-opus-7",
        ]),
        fallbackChain: [fallbackEntry],
      },
      noCacheDeps,
    )

    expect(result).toEqual({ model: "anthropic/claude-opus-5-6", fallbackEntry, matchedFallback: true })
  })

  test("#given user-configured category and fallback models with space-separated model names #when resolved #then trailing non-level words stay part of the model id", () => {
    const result = resolveModelForDelegateTask(
      {
        userModel: "cpa/Gemini 4 Argon",
        userFallbackModels: ["cpa/Kimi K3.1 Pro"],
        availableModels: new Set(["cpa/Kimi K3.1 Pro"]),
      },
      noCacheDeps,
    )

    expect(result).toEqual({
      model: "cpa/Kimi K3.1 Pro",
      variant: undefined,
      matchedFallback: true,
    })
  })
})
