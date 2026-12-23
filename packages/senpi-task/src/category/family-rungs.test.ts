import { describe, expect, test } from "bun:test"

import { resolveCategory } from "./index"

// #16240: a builtin category whose default, gate or rung names the latest member of a family follows the
// newest GA member its listed provider serves; a user-chosen model and the #14155 exact-tier lanes do not.

type FakeModel = { readonly provider: string; readonly id: string }

function registry(ids: readonly string[]) {
  const models: FakeModel[] = ids.map((id) => {
    const slash = id.indexOf("/")
    return { provider: id.slice(0, slash), id: id.slice(slash + 1) }
  })
  return {
    getAvailable: () => models,
    find: (provider: string, modelId: string) =>
      models.find((candidate) => candidate.provider === provider && candidate.id === modelId),
  }
}

function resolvedModel(result: ReturnType<typeof resolveCategory<FakeModel>>): string {
  if (result.kind !== "resolved") throw new Error(`expected resolved, got ${result.kind}`)
  return `${result.spec.provider}/${result.spec.modelId}`
}

describe("builtin categories follow the newest family member (#16240)", () => {
  test("#given the shipped Opus and a newer GA Opus #when unspecified-high resolves #then the newer Opus wins", () => {
    const result = resolveCategory(
      "unspecified-high",
      {},
      registry(["anthropic/claude-opus-5-6", "anthropic/claude-opus-5-7"]),
    )

    expect(resolvedModel(result)).toBe("anthropic/claude-opus-5-7")
  })

  test("#given only a newer GA Opus #when unspecified-high resolves #then it resolves to that Opus", () => {
    const result = resolveCategory("unspecified-high", {}, registry(["anthropic/claude-opus-5-7"]))

    expect(resolvedModel(result)).toBe("anthropic/claude-opus-5-7")
  })

  // A family rung is never served by an older member (#16242); Copilot listed only 5.5 when 5.6 became the default (#17622).
  test("#given a provider that serves Opus 5.5 but not 5.6 #when unspecified-high resolves #then the 5.5 rung serves it", () => {
    const result = resolveCategory("unspecified-high", {}, registry(["github-copilot/claude-opus-5.5"]))

    expect(resolvedModel(result)).toBe("github-copilot/claude-opus-5.5")
  })

  test("#given only a newer GA Astra #when the gated deep lane resolves #then the gate opens on it", () => {
    const result = resolveCategory("deep", {}, registry(["chatgpt-subscription/gpt-6.4-astra"]))

    expect(resolvedModel(result)).toBe("chatgpt-subscription/gpt-6.4-astra")
  })

  test("#given only a newer Astra Fast #when the exact deep lane resolves #then the Fast tier never serves it", () => {
    const result = resolveCategory("deep", {}, registry(["chatgpt-subscription/gpt-6.3-astra-fast"]))

    expect(result.kind).toBe("model_unavailable")
  })

  test("#given a user category model naming the shipped Opus #when a newer Opus is listed #then the user's model stays", () => {
    const result = resolveCategory(
      "unspecified-high",
      { categories: { "unspecified-high": { model: "anthropic/claude-opus-5-6" } } },
      registry(["anthropic/claude-opus-5-6", "anthropic/claude-opus-5-7"]),
    )

    expect(resolvedModel(result)).toBe("anthropic/claude-opus-5-6")
  })
})
