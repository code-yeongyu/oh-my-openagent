import { describe, expect, test } from "bun:test"

import {
  ChildModelScopeNotAppliedError,
  applyChildModelScope,
  childModelScope,
  type ChildScopedModel,
} from "./child-model-scope"
import { RunnerError } from "./runners/in-process/runner-error"

type FakeModel = ChildScopedModel["model"]

function model(provider: string, id: string): FakeModel {
  return { provider, id } as unknown as FakeModel
}

function registry(...models: FakeModel[]): { readonly getAvailable: () => FakeModel[] } {
  return { getAvailable: () => models }
}

function keys(scope: readonly ChildScopedModel[] | undefined): string[] | undefined {
  return scope?.map((entry) => `${entry.model.provider}/${entry.model.id}`)
}

function refusal(run: () => unknown): { readonly kind?: string; readonly cause?: string } {
  try {
    run()
    return {}
  } catch (error) {
    if (!RunnerError.is(error)) return { cause: String(error) }
    const cause = error.failure.cause
    return { kind: error.failure.kind, ...(cause instanceof Error ? { cause: cause.name } : {}) }
  }
}

describe("childModelScope (task.allowedProviders -> a child's scopedModels)", () => {
  const parent = registry(model("opencodex", "gpt-6"), model("opengateway", "deepseek/v4"), model("opencodex", "mini"))

  test("#given no task.allowedProviders #when the scope is derived #then the child keeps senpi's own scope", () => {
    expect(childModelScope(parent, undefined)).toBeUndefined()
  })

  test("#given a list #when the scope is derived #then it holds every available model of a listed provider only", () => {
    expect(keys(childModelScope(parent, ["opencodex"]))).toEqual(["opencodex/gpt-6", "opencodex/mini"])
  })

  test.each([
    { name: "an empty list", allowed: [] as string[], source: parent },
    { name: "a list naming no available provider", allowed: ["anthropic"], source: parent },
    { name: "no parent registry", allowed: ["opencodex"], source: undefined },
  ])(
    "#given $name #when the scope is derived #then it fails closed instead of an empty (= unrestricted) scope",
    ({ allowed, source }) => {
      expect(refusal(() => childModelScope(source, allowed))).toEqual({
        kind: "model_unavailable",
        cause: "ChildModelScopeEmptyError",
      })
    },
  )
})

describe("applyChildModelScope (the scope an engine reports back is the only proof)", () => {
  const scope: readonly ChildScopedModel[] = [
    { model: model("opencodex", "gpt-6") },
    { model: model("opencodex", "mini") },
  ]

  test("#given an engine that holds the scope #when it is applied #then it is sent once and nothing throws", async () => {
    const sent: unknown[] = []
    await applyChildModelScope("st_1", scope, {
      set: async (models) => {
        sent.push(models)
      },
      read: async () => [...scope].reverse(),
    })
    expect(sent).toEqual([scope])
  })

  test.each([
    { name: "keeps no scope (a dropped refusal)", read: async () => [] },
    {
      name: "reports a different scope",
      read: async () => [{ model: { provider: "opengateway", id: "x" } }, scope[0]],
    },
    { name: "reports no state", read: async () => undefined },
  ])("#given an engine that $name #when it is applied #then the start fails closed", async ({ read }) => {
    const error = await applyChildModelScope("st_1", scope, { set: async () => {}, read }).catch((caught) => caught)
    expect(error).toBeInstanceOf(ChildModelScopeNotAppliedError)
  })

  test("#given an engine that refuses the command #when it is applied #then the refusal is the reason", async () => {
    const error = await applyChildModelScope("st_1", scope, {
      set: async () => {
        throw new Error("refused: not granted")
      },
      read: async () => scope,
    }).catch((caught) => caught)
    expect(error).toBeInstanceOf(ChildModelScopeNotAppliedError)
    expect(error instanceof Error ? error.message : "").toContain("refused: not granted")
  })
})
