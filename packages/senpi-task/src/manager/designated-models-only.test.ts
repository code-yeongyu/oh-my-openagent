import { afterEach, describe, expect, test } from "bun:test"

import { cleanupProjects } from "./__fixtures__/manager-fakes"
import { PARENT, runCategoryChild as runChild, type DesignatedChildInput } from "./__fixtures__/designated-child"
import { ALT, CLAUDE, COUNT_TOOL, type ModelChainWorld } from "./__fixtures__/model-chain-world"

const PRIMARY = `${CLAUDE}/primary`
const SECOND = `${ALT}/rung`
const SIBLING = `${CLAUDE}/sibling`

let world: ModelChainWorld | undefined
afterEach(async () => {
  await world?.dispose()
  world = undefined
  cleanupProjects()
})

const runCategoryChild = (input: DesignatedChildInput) =>
  runChild(input, (adopted) => {
    world = adopted
  })

describe("a child runs only on its designated models, never on the parent's model", () => {
  test.each([
    ["unspecified-high", "quota", "usage limit (resets 3:20am)"],
    ["unspecified-high", "refusal", "refused"],
    ["unspecified-high", "auth", "not signed in"],
    ["deep", "quota", "usage limit (resets 3:20am)"],
    ["ultrabrain", "refusal", "refused"],
    ["quick", "auth", "not signed in"],
  ] as const)(
    "#given a %s child whose only model fails with %s #when the chain is exhausted #then the parent model is never called and the task fails typed naming the model and why",
    async (category, step, why) => {
      // given / when
      const { record, world } = await runCategoryChild({ category, chain: [PRIMARY], scripts: { [PRIMARY]: [step] } })

      // then
      expect(world.calls.map((call) => call.model)).toEqual([PRIMARY])
      expect(record.status).toBe("error")
      expect(record.failure_kind).toBe("model_chain_exhausted")
      expect(record.error_message).toContain(`${PRIMARY}: ${why}`)
      expect("parent_model" in record).toBe(false)
    },
    30_000,
  )

  test.each(["quota", "refusal", "auth"] as const)(
    "#given a two-model chain where both fail with %s #when the chain is exhausted #then both designated models ran, the parent never did, and the failure lists each",
    async (step) => {
      // given / when
      const { record, world } = await runCategoryChild({
        category: "deep",
        chain: [PRIMARY, SECOND],
        scripts: { [PRIMARY]: [step], [SECOND]: [step] },
      })

      // then
      expect(world.calls.map((call) => call.model)).not.toContain(PARENT)
      expect(new Set(world.calls.map((call) => call.model))).toEqual(new Set([PRIMARY, SECOND]))
      expect(record.status).toBe("error")
      expect(record.failure_kind).toBe("model_chain_exhausted")
      expect(record.error_message).toContain(`${PRIMARY}: `)
      expect(record.error_message).toContain(`${SECOND}: `)
    },
    30_000,
  )

  test("#given the only designated model ran a tool and then hit its usage limit #when the turn fails #then the tool ran once, the parent was never called, and the task fails typed", async () => {
    // given / when
    const { record, world } = await runCategoryChild({
      category: "deep",
      chain: [PRIMARY],
      scripts: { [PRIMARY]: [{ tool: COUNT_TOOL }, "quota"] },
    })

    // then
    expect(world.calls.map((call) => call.model)).toEqual([PRIMARY, PRIMARY])
    expect(world.toolRuns()).toBe(1)
    expect(record.status).toBe("error")
    expect(record.failure_kind).toBe("model_chain_exhausted")
    expect(record.error_message).toContain(`${PRIMARY}: usage limit (resets 3:20am)`)
  }, 30_000)

  test("#given a designated second model that works #when the first hits its usage limit #then the child completes on the second, never on the parent", async () => {
    // given / when
    const { record, world } = await runCategoryChild({
      category: "unspecified-low",
      chain: [PRIMARY, SECOND],
      scripts: { [PRIMARY]: ["quota"] },
    })

    // then
    expect(record.status).toBe("completed")
    expect(world.calls.map((call) => call.model)).toEqual([PRIMARY, SECOND])
  }, 30_000)

  test("#given a proxy whose credential pool is momentarily empty #when the first rung answers 400 unknown provider for model and then works #then the same rung is retried once and the task completes there", async () => {
    // given / when
    const { record, world } = await runCategoryChild({
      category: "deep",
      chain: [PRIMARY, SECOND],
      scripts: { [PRIMARY]: ["unknownProvider", "complete"] },
    })

    // then
    expect(record.status).toBe("completed")
    expect(world.calls.map((call) => call.model)).toEqual([PRIMARY, PRIMARY])
  })

  test("#given a proxy whose pool stays empty #when the first rung answers 400 unknown provider for model twice #then it is retried exactly once and the chain moves on to the second rung", async () => {
    // given / when
    const { record, world } = await runCategoryChild({
      category: "deep",
      chain: [PRIMARY, SECOND],
      scripts: { [PRIMARY]: ["unknownProvider", "unknownProvider"] },
    })

    // then
    expect(record.status).toBe("completed")
    expect(world.calls.map((call) => call.model)).toEqual([PRIMARY, PRIMARY, SECOND])
  })

  test("#given a model_not_found whose message is not the proxy's empty-pool wording #when the first rung answers it #then that rung is not retried", async () => {
    // given / when
    const { record, world } = await runCategoryChild({
      category: "deep",
      chain: [PRIMARY, SECOND],
      scripts: { [PRIMARY]: ["missingUnavailable"] },
    })

    // then
    expect(record.status).toBe("completed")
    expect(world.calls.map((call) => call.model)).toEqual([PRIMARY, SECOND])
  })

  test("#given a two-model chain whose first model is not served by its route #when it answers model_not_found #then the second designated model runs and the task completes (#11355)", async () => {
    // given / when
    const { record, world } = await runCategoryChild({
      category: "unspecified-high",
      chain: [PRIMARY, SECOND],
      scripts: { [PRIMARY]: ["missing"] },
    })

    // then
    expect(record.status).toBe("completed")
    expect(world.calls.map((call) => call.model)).toEqual([PRIMARY, SECOND])
    expect(record.model_refusals?.map((refusal) => [refusal.model, refusal.reason])).toEqual([
      [PRIMARY, "model_not_found"],
    ])
  })

  test("#given a model_not_found that also carries a 401 #when the next designated model is on the same provider #then that sibling still runs, because the answer is about one model (#11355)", async () => {
    // given / when
    const { record, world } = await runCategoryChild({
      category: "quick",
      chain: [PRIMARY, SIBLING],
      scripts: { [PRIMARY]: ["missing"] },
    })

    // then
    expect(record.status).toBe("completed")
    expect(world.calls.map((call) => call.model)).toEqual([PRIMARY, SIBLING])
  })

  test("#given a one-model chain whose model is not served by its route #when it answers model_not_found #then the task fails typed, listing the model with reason model not found, and no other model is called (#11355)", async () => {
    // given / when
    const { record, world } = await runCategoryChild({
      category: "deep",
      chain: [PRIMARY],
      scripts: { [PRIMARY]: ["missing"] },
    })

    // then
    expect(world.calls.map((call) => call.model)).toEqual([PRIMARY])
    expect(record.status).toBe("error")
    expect(record.failure_kind).toBe("model_chain_exhausted")
    expect(record.error_message).toContain(`${PRIMARY}: model not found`)
  })

  test("#given a two-model chain where both answer model_not_found #when the chain is exhausted #then exactly the designated models ran, never the parent's or a default model, and each is listed (#11355)", async () => {
    // given / when
    const { record, world } = await runCategoryChild({
      category: "deep",
      chain: [PRIMARY, SECOND],
      scripts: { [PRIMARY]: ["missing"], [SECOND]: ["missing"] },
    })

    // then
    expect(world.calls.map((call) => call.model)).toEqual([PRIMARY, SECOND])
    expect(record.status).toBe("error")
    expect(record.failure_kind).toBe("model_chain_exhausted")
    expect(record.error_message).toContain(`${PRIMARY}: model not found`)
    expect(record.error_message).toContain(`${SECOND}: model not found`)
  })
})

// Every provider request the child made, counted per model: a retry of a missing model, a skipped rung, or a walk
// that loops back to the head all change these counts (#11355 review).
function attemptsPerModel(calls: ModelChainWorld["calls"]): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const call of calls) counts[call.model] = (counts[call.model] ?? 0) + 1
  return counts
}

describe("a model its route does not serve hands the task to the next designated model exactly once (#11355)", () => {
  const CHAIN = [PRIMARY, SECOND, SIBLING]

  test.each(["missing", "missingUnavailable"] as const)(
    "#given a three-model chain whose first model answers %s #when the walk moves on #then the first model was tried once, the second once, the third never, and the second completes",
    async (step) => {
      // given / when
      const { record, world } = await runCategoryChild({
        category: "unspecified-high",
        chain: CHAIN,
        scripts: { [PRIMARY]: [step] },
      })

      // then
      expect(attemptsPerModel(world.calls)).toEqual({ [PRIMARY]: 1, [SECOND]: 1 })
      expect(record.status).toBe("completed")
      expect(record.model).toBe(SECOND)
    },
  )

  test("#given a three-model chain whose first two models are not served #when each answers model_not_found #then each model is tried exactly once in order and the third completes", async () => {
    // given / when
    const { record, world } = await runCategoryChild({
      category: "unspecified-high",
      chain: CHAIN,
      scripts: { [PRIMARY]: ["missing"], [SECOND]: ["missingUnavailable"] },
    })

    // then
    expect(world.calls.map((call) => call.model)).toEqual(CHAIN)
    expect(record.status).toBe("completed")
    expect(record.model).toBe(SIBLING)
    expect(record.model_refusals?.map((refusal) => [refusal.model, refusal.reason])).toEqual([
      [PRIMARY, "model_not_found"],
      [SECOND, "model_not_found"],
    ])
  })

  test("#given a three-model chain where no model is served #when the chain is exhausted #then each model was tried exactly once, the walk never looped back, and the task fails typed listing all three", async () => {
    // given / when
    const { record, world } = await runCategoryChild({
      category: "deep",
      chain: CHAIN,
      // A second scripted answer completes: a retry or a loop back to any model would finish the task instead.
      scripts: {
        [PRIMARY]: ["missing", "complete"],
        [SECOND]: ["missingUnavailable", "complete"],
        [SIBLING]: ["missing", "complete"],
      },
    })

    // then
    expect(attemptsPerModel(world.calls)).toEqual({ [PRIMARY]: 1, [SECOND]: 1, [SIBLING]: 1 })
    expect(world.calls.map((call) => call.model)).toEqual(CHAIN)
    expect(record.status).toBe("error")
    expect(record.failure_kind).toBe("model_chain_exhausted")
    for (const model of CHAIN) expect(record.error_message).toContain(`${model}: model not found`)
  })
})
