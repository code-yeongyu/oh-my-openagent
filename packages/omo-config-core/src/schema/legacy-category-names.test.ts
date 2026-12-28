import { describe, expect, test } from "bun:test"

import { canonicalCategoryName, canonicalizeLegacyCategoryNames, hasLegacyCategoryNames } from "./legacy-category-names"

describe("canonicalCategoryName", () => {
  test("#given retired builtin names #when canonicalized #then they resolve to their supported categories", () => {
    expect(canonicalCategoryName("artistry")).toBe("visual-engineering")
    expect(canonicalCategoryName("git")).toBe("quick")
    expect(canonicalCategoryName("ultrabrain")).toBe("deep")
    expect(canonicalCategoryName("writing")).toBe("unspecified-low")
  })

  test("#given either retired split key #when canonicalized #then it becomes deep", () => {
    expect(canonicalCategoryName("deep-low")).toBe("deep")
    expect(canonicalCategoryName("deep-high")).toBe("deep")
  })

  test("#given a live category name #when canonicalized #then it is returned unchanged", () => {
    for (const name of ["deep", "quick", "my-custom-lane"]) {
      expect(canonicalCategoryName(name)).toBe(name)
    }
  })
})

describe("canonicalizeLegacyCategoryNames", () => {
  test("#given a split name in every layer a category key can appear #when canonicalized #then each one is renamed and reported", () => {
    // given
    const document = {
      categories: { "deep-low": { model: "a/b" }, quick: { model: "c/d" } },
      "[senpi]": { categories: { "deep-high": { reasoning: "high" } } },
      "[opencode]": { categories: { "deep-low": { model: "e/f" } } },
      "[codex]": { categories: { "deep-high": { model: "g/h" } } },
      profiles: {
        kimi: {
          categories: { "deep-low": { model: "i/j" } },
          "[senpi]": { categories: { "deep-high": { model: "k/l" } } },
        },
      },
    }

    // when
    const result = canonicalizeLegacyCategoryNames(document)

    // then
    expect(result.document).toEqual({
      categories: { deep: { model: "a/b" }, quick: { model: "c/d" } },
      "[senpi]": { categories: { deep: { reasoning: "high" } } },
      "[opencode]": { categories: { deep: { model: "e/f" } } },
      "[codex]": { categories: { deep: { model: "g/h" } } },
      profiles: {
        kimi: {
          categories: { deep: { model: "i/j" } },
          "[senpi]": { categories: { deep: { model: "k/l" } } },
        },
      },
    })
    expect(result.renames.map(({ path }) => path)).toEqual([
      "categories.deep-low",
      "[senpi].categories.deep-high",
      "[opencode].categories.deep-low",
      "[codex].categories.deep-high",
      "profiles.kimi.categories.deep-low",
      "profiles.kimi.[senpi].categories.deep-high",
    ])
  })

  test("#given a split name as a category VALUE on a team member or a memory reflection #when canonicalized #then the value is renamed too", () => {
    // given
    const document = {
      teams: {
        reviewers: {
          leadAgentId: "lead",
          members: [
            { name: "one", kind: "category", category: "deep-high", prompt: "go" },
            { name: "two", kind: "category", category: "quick", prompt: "go" },
          ],
        },
      },
      "[senpi]": { memory: { reflection: { category: "deep-low" } } },
    }

    // when
    const result = canonicalizeLegacyCategoryNames(document)

    // then
    expect(result.document).toEqual({
      teams: {
        reviewers: {
          leadAgentId: "lead",
          members: [
            { name: "one", kind: "category", category: "deep", prompt: "go" },
            { name: "two", kind: "category", category: "quick", prompt: "go" },
          ],
        },
      },
      "[senpi]": { memory: { reflection: { category: "deep" } } },
    })
    expect(result.renames.map(({ path }) => path)).toEqual([
      "teams.reviewers.members.0.category",
      "[senpi].memory.reflection.category",
    ])
  })

  test("#given ultrabrain as a category key and value #when canonicalized #then both become deep", () => {
    // given
    const document = {
      categories: { ultrabrain: { model: "legacy/model" } },
      teams: { reviewers: { members: [{ name: "one", kind: "category", category: "ultrabrain", prompt: "go" }] } },
    }

    // when
    const result = canonicalizeLegacyCategoryNames(document)

    // then
    expect(result.document).toEqual({
      categories: { deep: { model: "legacy/model" } },
      teams: { reviewers: { members: [{ name: "one", kind: "category", category: "deep", prompt: "go" }] } },
    })
    expect(result.renames).toEqual([
      { canonical: "deep", dropped: false, legacy: "ultrabrain", path: "categories.ultrabrain" },
      { canonical: "deep", dropped: false, legacy: "ultrabrain", path: "teams.reviewers.members.0.category" },
    ])
  })

  test("#given deep next to a split name #when canonicalized #then the canonical entry wins and the legacy one is reported as dropped", () => {
    // given
    const document = { categories: { "deep-high": { model: "legacy/model" }, deep: { model: "canonical/model" } } }

    // when
    const result = canonicalizeLegacyCategoryNames(document)

    // then
    expect(result.document).toEqual({ categories: { deep: { model: "canonical/model" } } })
    expect(result.renames).toEqual([
      { canonical: "deep", dropped: true, legacy: "deep-high", path: "categories.deep-high" },
    ])
  })

  test("#given both split names without deep #when canonicalized #then the first one becomes deep and the later one is dropped", () => {
    // given
    const document = { categories: { "deep-high": { model: "first/model" }, "deep-low": { model: "second/model" } } }

    // when
    const result = canonicalizeLegacyCategoryNames(document)

    // then
    expect(result.document).toEqual({ categories: { deep: { model: "first/model" } } })
    expect(result.renames).toEqual([
      { canonical: "deep", dropped: false, legacy: "deep-high", path: "categories.deep-high" },
      { canonical: "deep", dropped: true, legacy: "deep-low", path: "categories.deep-low" },
    ])
  })

  test("#given a config that never names a retired category #when canonicalized #then the document is unchanged and nothing is reported", () => {
    // given
    const document = {
      categories: { deep: { model: "a/b" }, quick: { model: "c/d" } },
      teams: { r: { members: [{ name: "one", kind: "category", category: "deep", prompt: "go" }] } },
    }

    // when
    const result = canonicalizeLegacyCategoryNames(document)

    // then
    expect(result.document).toEqual(document)
    expect(result.renames).toEqual([])
    expect(hasLegacyCategoryNames(document)).toBe(false)
  })

  test("#given a prompt_append that merely mentions a split name #when canonicalized #then free text is never rewritten", () => {
    // given
    const document = { categories: { deep: { prompt_append: "deep-low and deep-high work lands here" } } }

    // when
    const result = canonicalizeLegacyCategoryNames(document)

    // then
    expect(result.document).toEqual(document)
    expect(result.renames).toEqual([])
  })
})
