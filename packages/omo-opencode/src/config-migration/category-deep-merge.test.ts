import { describe, expect, test } from "bun:test"

import { CATEGORY_DEEP_MERGE_MIGRATION_ID, transformCategoryDeepMerge } from "./category-deep-merge"

describe("transformCategoryDeepMerge", () => {
  test("#given a config naming deep-low and deep-high as keys and values #when transformed #then every reference becomes deep and is reported", () => {
    // given
    const document = {
      categories: { "deep-high": { model: "openai/gpt-6-astra", reasoning: "high" } },
      "[senpi]": { memory: { reflection: { category: "deep-low" } } },
      teams: { r: { members: [{ name: "one", kind: "category", category: "deep-high", prompt: "go" }] } },
    }

    // when
    const result = transformCategoryDeepMerge(document)

    // then
    expect(result.document).toEqual({
      categories: { deep: { model: "openai/gpt-6-astra", reasoning: "high" } },
      "[senpi]": { memory: { reflection: { category: "deep" } } },
      teams: { r: { members: [{ name: "one", kind: "category", category: "deep", prompt: "go" }] } },
    })
    expect(result.diagnostics).toEqual([
      "categories.deep-high renamed to deep",
      "[senpi].memory.reflection.category renamed to deep",
      "teams.r.members.0.category renamed to deep",
    ])
  })

  test("#given deep-low and deep-high without deep #when transformed #then the first entry becomes deep and the later one is reported dropped", () => {
    // given
    const document = { categories: { "deep-low": { model: "first/model" }, "deep-high": { model: "second/model" } } }

    // when
    const result = transformCategoryDeepMerge(document)

    // then
    expect(result.document).toEqual({ categories: { deep: { model: "first/model" } } })
    expect(result.diagnostics).toEqual([
      "categories.deep-low renamed to deep",
      "categories.deep-high removed: deep is already configured",
    ])
  })

  test("#given deep next to a legacy name #when transformed #then the canonical entry survives and the drop is reported", () => {
    // given
    const document = { categories: { "deep-low": { model: "legacy/model" }, deep: { model: "canonical/model" } } }

    // when
    const result = transformCategoryDeepMerge(document)

    // then
    expect(result.document).toEqual({ categories: { deep: { model: "canonical/model" } } })
    expect(result.diagnostics).toEqual(["categories.deep-low removed: deep is already configured"])
  })

  test("#given a config that never named a legacy category #when transformed #then the document is unchanged with no diagnostics", () => {
    // given
    const document = { categories: { deep: { model: "openai/gpt-6-astra" } }, task: { default_concurrency: 4 } }

    // when
    const result = transformCategoryDeepMerge(document)

    // then
    expect(result.document).toEqual(document)
    expect(result.diagnostics).toEqual([])
  })

  test("#given the migration id #then it differs from the shipped deep-split id whose marker would skip it", () => {
    expect(CATEGORY_DEEP_MERGE_MIGRATION_ID).toBe("2026-12-category-deep-merge")
  })
})
