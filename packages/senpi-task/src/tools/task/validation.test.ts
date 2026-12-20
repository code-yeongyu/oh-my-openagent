import { describe, expect, test } from "bun:test"

import type { ResolvedSpawnItem, TaskToolDetails, TaskToolItemDetail } from "./types"
import { resolveSpawnItems, validateBatchShape, validateTaskTarget } from "./validation"

describe("validateTaskTarget", () => {
  test("#given only category #when validated #then resolves to a category selection", () => {
    // given
    const params = { prompt: "do it", category: "quick" }

    // when
    const result = validateTaskTarget(params)

    // then
    expect(result).toEqual({ kind: "category", category: "quick" })
  })

  test.each([
    [" deep-low ", "deep"],
    ["deep-high", "deep"],
    ["artistry", "visual-engineering"],
    ["writing", "unspecified-low"],
    ["git", "quick"],
    ["ultrabrain", "unspecified-high"],
  ])("canonicalizes retired %s to %s at spawn", (legacy, category) => {
    expect(validateTaskTarget({ prompt: "do it", category: legacy })).toEqual({ kind: "category", category })
  })

  test("#given a live category name #when validated #then it passes through unchanged", () => {
    for (const category of ["deep", "unspecified-high", "my-own-lane"]) {
      expect(validateTaskTarget({ prompt: "do it", category })).toEqual({ kind: "category", category })
    }
  })

  test("#given only subagent_type #when validated #then resolves to a subagent selection", () => {
    // given
    const params = { prompt: "do it", subagent_type: "plan-reviewer" }

    // when
    const result = validateTaskTarget(params)

    // then
    expect(result).toEqual({ kind: "subagent_type", subagentType: "plan-reviewer" })
  })

  test("#given a retired curated subagent_type #when validated #then it passes through untouched like any other name", () => {
    // when
    const result = validateTaskTarget({ prompt: "do it", subagent_type: "momus" })

    // then
    expect(result).toEqual({ kind: "subagent_type", subagentType: "momus" })
  })

  test("#given a canonical subagent_type #when validated #then the selection carries only the submitted id", () => {
    // when
    const result = validateTaskTarget({ prompt: "do it", subagent_type: "plan-consultant" })

    // then
    expect(result).toEqual({ kind: "subagent_type", subagentType: "plan-consultant" })
  })

  test("#given an unknown subagent_type #when validated #then it passes through untouched", () => {
    // when
    const result = validateTaskTarget({ prompt: "do it", subagent_type: " custom-agent " })

    // then
    expect(result).toEqual({ kind: "subagent_type", subagentType: "custom-agent" })
  })

  test("#given a batch item with a retired curated subagent_type #when items are resolved #then the item carries the submitted id verbatim", () => {
    // when
    const result = resolveSpawnItems({
      tasks: [
        { prompt: "a", subagent_type: "metis" },
        { prompt: "b", subagent_type: "explore" },
      ],
    })

    // then
    expect(result.kind).toBe("ok")
    if (result.kind !== "ok") throw new Error("expected ok")
    expect(result.items[0]).toMatchObject({ kind: "subagent_type", subagentType: "metis" })
    expect(result.items[0]).not.toHaveProperty("legacySubagentType")
    expect(result.items[1]).toMatchObject({ kind: "subagent_type", subagentType: "explore" })
    expect(result.items[1]).not.toHaveProperty("legacySubagentType")
  })

  test("#given both category and subagent_type #when validated #then returns a typed both_targets error", () => {
    // given
    const params = { prompt: "do it", category: "quick", subagent_type: "momus" }

    // when
    const result = validateTaskTarget(params)

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.code).toBe("both_targets")
    expect(result.error.message).toContain("EITHER category OR subagent_type")
    expect(result.error.message).toContain("not both")
    // the call hard-fails and spawns nothing, so the message must not claim subagent_type "is ignored"
    expect(result.error.message).not.toContain("ignored")
    expect(result.error.message).toContain("Remove one and retry")
  })

  test("#given neither category nor subagent_type #when validated #then returns a typed no_target error", () => {
    // given
    const params = { prompt: "do it" }

    // when
    const result = validateTaskTarget(params)

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.code).toBe("no_target")
    expect(result.error.message).toContain("MUST provide EITHER category OR subagent_type")
  })

  test("#given empty-string category #when validated #then treated as absent (no_target)", () => {
    // given
    const params = { prompt: "do it", category: "  " }

    // when
    const result = validateTaskTarget(params)

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.code).toBe("no_target")
  })
})

describe("validateBatchShape", () => {
  test("#given prompt without tasks w2val #when shape-validated #then resolves to single", () => {
    // given
    const params = { prompt: "do it", category: "quick" }

    // when
    const result = validateBatchShape(params)

    // then
    expect(result).toEqual({ kind: "single" })
  })

  test("#given tasks without prompt w2val #when shape-validated #then resolves to batch", () => {
    // given
    const params = { tasks: [{ prompt: "a", category: "quick" }] }

    // when
    const result = validateBatchShape(params)

    // then
    expect(result).toEqual({ kind: "batch" })
  })

  test("#given both prompt and tasks w2val #when shape-validated #then names both fields in a typed error", () => {
    // given
    const params = { prompt: "do it", tasks: [{ prompt: "a", category: "quick" }] }

    // when
    const result = validateBatchShape(params)

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.code).toBe("prompt_and_tasks")
    expect(result.error.message).toContain("prompt")
    expect(result.error.message).toContain("tasks")
  })

  test("#given neither prompt nor tasks w2val #when shape-validated #then returns a no_prompt_or_tasks error", () => {
    // given
    const params = { category: "quick" }

    // when
    const result = validateBatchShape(params)

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.code).toBe("no_prompt_or_tasks")
  })

  test("#given an empty tasks array w2val #when shape-validated #then returns an empty_tasks error", () => {
    // given
    const params = { tasks: [] }

    // when
    const result = validateBatchShape(params)

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.code).toBe("empty_tasks")
  })
})

describe("resolveSpawnItems", () => {
  test("#given legacy single-prompt params w2val #when resolved #then yields exactly one ResolvedSpawnItem (regression)", () => {
    // given
    const params = {
      prompt: "do it",
      subagent_type: "my-reviewer",
      model: "anthropic/claude-opus-4",
      load_skills: ["a"],
    }

    // when
    const result = resolveSpawnItems(params)

    // then
    expect(result.kind).toBe("ok")
    if (result.kind !== "ok") throw new Error("expected ok")
    expect(result.items).toHaveLength(1)
    const item = result.items[0]
    if (item === undefined) throw new Error("expected item")
    expect(item.kind).toBe("subagent_type")
    if (item.kind !== "subagent_type") throw new Error("expected subagent_type")
    expect(item.subagentType).toBe("my-reviewer")
    expect(item.prompt).toBe("do it")
    expect(item.model).toBe("anthropic/claude-opus-4")
    expect(item.load_skills).toEqual(["a"])
  })

  test("#given a 3-item batch w2val #when resolved #then inherits top-level model/subagent and item overrides win", () => {
    // given
    const params = {
      subagent_type: "my-reviewer",
      model: "anthropic/claude-opus-4",
      load_skills: ["shared"],
      tasks: [
        { prompt: "one" },
        { prompt: "two", model: "anthropic/claude-haiku" },
        { prompt: "three", load_skills: ["extra"] },
      ],
    }

    // when
    const result = resolveSpawnItems(params)

    // then
    expect(result.kind).toBe("ok")
    if (result.kind !== "ok") throw new Error("expected ok")
    expect(result.items).toHaveLength(3)
    const [first, second, third] = result.items
    if (first === undefined || second === undefined || third === undefined) throw new Error("expected 3 items")
    expect(first.kind).toBe("subagent_type")
    expect(second.kind).toBe("subagent_type")
    expect(third.kind).toBe("subagent_type")
    if (first.kind !== "subagent_type" || second.kind !== "subagent_type" || third.kind !== "subagent_type") {
      throw new Error("expected subagent_type")
    }
    expect(first.subagentType).toBe("my-reviewer")
    expect(second.subagentType).toBe("my-reviewer")
    expect(third.subagentType).toBe("my-reviewer")
    expect(first.model).toBe("anthropic/claude-opus-4")
    expect(second.model).toBe("anthropic/claude-haiku")
    expect(third.model).toBe("anthropic/claude-opus-4")
    expect(first.load_skills).toEqual(["shared"])
    expect(second.load_skills).toEqual(["shared"])
    expect(third.load_skills).toEqual(["extra"])
  })

  test("#given an item subagent_type w2val #when resolved #then it suppresses the inherited top-level category", () => {
    // given
    const params = {
      category: "quick",
      tasks: [{ prompt: "one" }, { prompt: "two", subagent_type: "plan-reviewer" }],
    }

    // when
    const result = resolveSpawnItems(params)

    // then
    expect(result.kind).toBe("ok")
    if (result.kind !== "ok") throw new Error("expected ok")
    const [inherited, suppressed] = result.items
    if (inherited === undefined || suppressed === undefined) throw new Error("expected 2 items")
    expect(inherited.kind).toBe("category")
    if (inherited.kind !== "category") throw new Error("expected category")
    expect(inherited.category).toBe("quick")
    expect(suppressed.kind).toBe("subagent_type")
    if (suppressed.kind !== "subagent_type") throw new Error("expected subagent_type")
    expect(suppressed.subagentType).toBe("plan-reviewer")
    expect("category" in suppressed).toBe(false)
  })

  test("#given both prompt and tasks w2val #when resolved #then returns a typed error naming both fields", () => {
    // given
    const params = { prompt: "do it", tasks: [{ prompt: "a", category: "quick" }] }

    // when
    const result = resolveSpawnItems(params)

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.message).toContain("prompt")
    expect(result.error.message).toContain("tasks")
  })

  test("#given neither prompt nor tasks w2val #when resolved #then returns a typed error", () => {
    // given
    const params = { category: "quick" }

    // when
    const result = resolveSpawnItems(params)

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.code).toBe("no_prompt_or_tasks")
  })

  test("#given an empty tasks array w2val #when resolved #then returns a typed error", () => {
    // given
    const params = { tasks: [] }

    // when
    const result = resolveSpawnItems(params)

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.code).toBe("empty_tasks")
  })

  test("#given an item with both category and subagent_type w2val #when resolved #then returns an item_target error naming the index", () => {
    // given
    const params = {
      category: "quick",
      tasks: [{ prompt: "ok" }, { prompt: "bad", category: "deep", subagent_type: "plan-reviewer" }],
    }

    // when
    const result = resolveSpawnItems(params)

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    if (result.error.code !== "item_target") throw new Error("expected item_target error")
    expect(result.error.index).toBe(1)
    expect(result.error.message).toContain("1")
  })
})

describe("resolveSpawnItems task_summary", () => {
  test("#given a single spawn with a task_summary #when resolved #then the item carries the summary", () => {
    // given / when
    const resolved = resolveSpawnItems({
      prompt: "TASK: Audit the boundary.",
      task_summary: "Audit the boundary",
      category: "quick",
    })

    // then
    expect(resolved.kind).toBe("ok")
    if (resolved.kind !== "ok") throw new Error(resolved.error.message)
    expect(resolved.items[0]?.task_summary).toBe("Audit the boundary")
  })

  test("#given batch items with and without task_summary #when resolved #then summaries stay per-item and never inherit", () => {
    // given / when
    const resolved = resolveSpawnItems({
      task_summary: "Top-level summary",
      category: "quick",
      tasks: [{ prompt: "TASK: first.", task_summary: "First summary" }, { prompt: "TASK: second." }],
    })

    // then
    expect(resolved.kind).toBe("ok")
    if (resolved.kind !== "ok") throw new Error(resolved.error.message)
    expect(resolved.items[0]?.task_summary).toBe("First summary")
    expect(resolved.items[1]?.task_summary).toBeUndefined()
  })
})

describe("batch spawn types", () => {
  test("#given the new batch types w2val #when imported #then ResolvedSpawnItem and TaskToolItemDetail are exported with the documented shape", () => {
    // @allow construct values of the exported union types to prove both the export and shape
    const item: ResolvedSpawnItem = { prompt: "p", load_skills: [], kind: "category", category: "quick" }
    const subagentItem: ResolvedSpawnItem = {
      prompt: "p",
      load_skills: [],
      kind: "subagent_type",
      subagentType: "plan-reviewer",
    }
    const detail: TaskToolItemDetail = { task_id: "t1", status: "completed" }

    expect(item.kind).toBe("category")
    expect(subagentItem.kind).toBe("subagent_type")
    expect(detail.status).toBe("completed")
  })

  test("#given TaskToolDetails w2val #when constructed with items #then the additive items field is accepted", () => {
    // given
    const withItems: TaskToolDetails = {
      task_id: "t1",
      status: "completed",
      mode: "spawn",
      items: [{ task_id: "c1", status: "completed" }],
    }

    // then
    expect(withItems.items).toHaveLength(1)
    expect(withItems.items?.[0]?.task_id).toBe("c1")
  })
})

describe("validateTaskTarget category+model exclusivity", () => {
  test("#given category with model #when validated #then returns a typed category_with_model error", () => {
    // given
    const params = { prompt: "p", category: "architect", model: "chatgpt-subscription/gpt-5.6-luna-fast" }

    // when
    const result = validateTaskTarget(params)

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.code).toBe("category_with_model")
    expect(result.error.message).toContain("omo.json")
  })

  test("#given a custom subagent_type with model #when validated #then resolves to a subagent selection", () => {
    // given
    const params = { prompt: "p", subagent_type: "my-reviewer", model: "openai/gpt-5.6-sol" }

    // when
    const result = validateTaskTarget(params)

    // then
    expect(result).toEqual({ kind: "subagent_type", subagentType: "my-reviewer" })
  })
})

describe("validateTaskTarget builtin agent+model refusal", () => {
  const builtinNames = [
    "explore",
    "librarian",
    "plan-consultant",
    "plan-reviewer",
    "omo-native-code-reviewer",
    "omo-native-qa-executor",
    "omo-native-gate-reviewer",
    // a retired spelling resolves to the same builtin, so it is refused the same way
    "omo-senpi-code-reviewer",
  ]

  for (const name of builtinNames) {
    test(`#given subagent_type ${name} with a model #when validated #then the error code is agent_with_model`, () => {
      // given
      const params = { prompt: "p", subagent_type: name, model: "anthropic/claude-opus-5-5" }

      // when
      const result = validateTaskTarget(params)

      // then
      expect(result.kind).toBe("error")
      if (result.kind !== "error") throw new Error("expected error")
      expect(result.error.code).toBe("agent_with_model")
    })
  }

  test("#given subagent_type explore without a model #when validated #then resolves to a subagent selection", () => {
    // given
    const params = { prompt: "p", subagent_type: "explore" }

    // when
    const result = validateTaskTarget(params)

    // then
    expect(result).toEqual({ kind: "subagent_type", subagentType: "explore" })
  })

  test("#given a batch whose second item names explore with a model #when resolved #then it fails as item_target at index 1", () => {
    // given / when
    const result = resolveSpawnItems({
      tasks: [
        { prompt: "one", subagent_type: "explore" },
        { prompt: "two", subagent_type: "explore", model: "anthropic/claude-opus-5-5" },
      ],
    })

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error).toMatchObject({ code: "item_target", index: 1 })
  })
})

describe("resolveSpawnItems category+model exclusivity", () => {
  test("#given single-form category with a model override #then returns an item_target error", () => {
    // given / when
    const result = resolveSpawnItems({ prompt: "p", category: "quick", model: "openai/gpt-5.6-luna-fast" })

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.code).toBe("item_target")
    expect(result.error.message).toContain("omo.json")
  })

  test("#given a top-level model inherited by a category item #then returns an item_target error", () => {
    // given / when
    const result = resolveSpawnItems({
      model: "openai/gpt-5.6-luna-fast",
      tasks: [{ prompt: "one", category: "quick" }],
    })

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.code).toBe("item_target")
    expect(result.error.message).toContain("Task item 0")
  })

  test("#given a top-level category and an item model #then returns an item_target error", () => {
    // given / when
    const result = resolveSpawnItems({
      category: "quick",
      tasks: [{ prompt: "one" }, { prompt: "two", model: "openai/gpt-5.6-luna-fast" }],
    })

    // then
    expect(result.kind).toBe("error")
    if (result.kind !== "error") throw new Error("expected error")
    expect(result.error.code).toBe("item_target")
    expect(result.error.message).toContain("Task item 1")
  })

  test("#given subagent items inheriting a top-level model #then resolves ok with the model attached", () => {
    // given / when
    const result = resolveSpawnItems({
      subagent_type: "my-reviewer",
      model: "openai/gpt-5.6-sol",
      tasks: [{ prompt: "one" }],
    })

    // then
    expect(result.kind).toBe("ok")
    if (result.kind !== "ok") throw new Error("expected ok")
    expect(result.items[0]?.model).toBe("openai/gpt-5.6-sol")
  })
})
