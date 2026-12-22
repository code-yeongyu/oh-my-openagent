import { resolveCategory } from "../src/category"
import type { CategoryResolutionResult, SenpiModelRegistryPort } from "../src/category"

type QaModel = {
  readonly provider: string
  readonly id: string
}

function model(provider: string, id: string): QaModel {
  return { provider, id }
}

function registry(models: readonly QaModel[]): SenpiModelRegistryPort<QaModel> {
  return {
    getAvailable: () => models,
    find: (provider, modelId) =>
      models.find((candidate) => candidate.provider === provider && candidate.id === modelId),
  }
}

function resolved(
  category: string,
  availableModels: readonly QaModel[],
): Extract<CategoryResolutionResult<QaModel>, { readonly kind: "resolved" }> {
  const result = resolveCategory(category, {}, registry(availableModels))
  if (result.kind !== "resolved") {
    throw new Error(`${category} did not resolve: ${result.kind}`)
  }
  return result
}

const scenarios = {
  visualPrimary: resolved("visual-engineering", [
    model("anthropic", "claude-fable-5-2"),
    model("anthropic-subscription", "claude-fable-5-2"),
  ]),
  visualApiFallback: resolved("visual-engineering", [model("anthropic", "claude-fable-5-2")]),
  visualFable51Fallback: resolved("visual-engineering", [model("anthropic", "claude-fable-5-1")]),
  visualOpusFallback: resolved("visual-engineering", [model("anthropic", "claude-opus-5-5")]),
  visualKimiFallback: resolved("visual-engineering", [model("kimi-coding", "kimi-k3.1-pro")]),
  unspecifiedLowPrimary: resolved("unspecified-low", [model("anthropic", "claude-sonnet-5-5")]),
  unspecifiedLowSolFallback: resolved("unspecified-low", [model("openai", "gpt-6.2-sol")]),
  unspecifiedLowSonnetFallback: resolved("unspecified-low", [model("anthropic", "claude-sonnet-5")]),
  quickPrimary: resolved("quick", [model("chatgpt-subscription", "gpt-6-luna-fast")]),
  quickDeepseekFallback: resolved("quick", [model("deepseek", "deepseek-flash")]),
  quickGrokFallback: resolved("quick", [model("xai", "grok-4.20-0309-non-reasoning")]),
  unspecifiedHighPrimary: resolved("unspecified-high", [model("anthropic", "claude-opus-5-5")]),
  unspecifiedHighKimiFallback: resolved("unspecified-high", [model("kimi-coding", "kimi-k3.1-pro")]),
}

const observed = Object.fromEntries(
  Object.entries(scenarios).map(([name, result]) => [
    name,
    {
      selectedModel: result.modelSelection.selectedModel,
      variant: result.spec.variant ?? null,
      matchedFallback: result.modelSelection.matchedFallback,
    },
  ]),
)

console.log(JSON.stringify(observed, null, 2))
