import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

import { afterEach, describe, expect, test } from "bun:test"

import { loadSenpiBarrel } from "../lazy/senpi-barrel"
import { cleanupProjects } from "./__fixtures__/manager-fakes"
import {
  runCategoryChild as runChild,
  runCategoryChildren,
  type DesignatedChildInput,
} from "./__fixtures__/designated-child"
import { chainIds } from "./__fixtures__/model-chain-ids"
import { COUNT_TOOL, type ModelChainWorld } from "./__fixtures__/model-chain-world"

// #12006 / #11781 on every runner: a process child and a host session build their settings from the
// user's settings file, where senpi's own fallback (user chains over the shipped defaults) is on, and
// senpi layers its shipped chains over any chain map, so even a pinned chain's last rung can walk on.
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
const calledModels = (adopted: ModelChainWorld) => adopted.calls.map((call) => call.model)
const modelId = (display: string) => display.slice(display.indexOf("/") + 1)
const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex")

describe.each(["in-process", "process", "host"] as const)("a %s child runs only on its designated models", (runner) => {
  const { primary, second, parent, opus55, shippedRung } = chainIds(runner)
  const userChains = { [primary]: [parent, second], [opus55]: [parent, second] }

  test.each([
    ["quota", "usage limit (resets 3:20am)"],
    ["missing", "model not found"],
  ] as const)(
    "#given the user's settings chain its only model to the parent's and another model #when that model answers %s #then no other model is called and the task fails typed",
    async (step, reason) => {
      // given / when
      const { record, world } = await runCategoryChild({
        runner,
        category: "deep",
        chain: [primary],
        scripts: { [primary]: [step] },
        userFallbackChains: userChains,
      })

      // then
      expect(calledModels(world)).toEqual([primary])
      expect(record.status).toBe("error")
      expect(record.failure_kind).toBe("model_chain_exhausted")
      expect(record.error_message).toContain(`${primary}: ${reason}`)
    },
    60_000,
  )

  test.each(["refusal", "missing"] as const)(
    "#given a two-model chain and user chains that name other models #when both answer %s #then only the two designated models ran, and the shipped default after the second never did",
    async (step) => {
      // given / when
      const last = step === "missing" ? second : opus55
      const { record, world } = await runCategoryChild({
        runner,
        category: "deep",
        chain: [primary, last],
        scripts: { [primary]: [step], [last]: [step] },
        userFallbackChains: userChains,
      })

      // then
      expect(new Set(calledModels(world))).toEqual(new Set([primary, last]))
      if (step === "missing") expect(calledModels(world)).toEqual([primary, last])
      expect(calledModels(world)).not.toContain(shippedRung)
      expect(record.status).toBe("error")
      expect(record.failure_kind).toBe("model_chain_exhausted")
    },
    60_000,
  )

  // A tool that runs in the child's own engine: the parent's shared tool in process, a builtin elsewhere.
  const tool = { tool: runner === "in-process" ? COUNT_TOOL : "ls" }
  test.each([
    // The proxy's "unknown provider for model" is an empty credential pool: senpi retries the same model once before
    // the hop (senpi#8865, omo#17080), so those rows answer it twice and record one extra call on the first model.
    ["is spent", ["quota"], 0, false],
    ["answers model_not_found (#11355)", ["missing"], 0, false],
    ["answers 400 unknown provider (#10832)", ["unknownProvider", "unknownProvider"], 0, true],
    [
      "ran a tool and then answers 400 unknown provider (#10832)",
      [tool, "unknownProvider", "unknownProvider"],
      1,
      true,
    ],
  ] as const)(
    "#given a two-model chain whose first model %s #when the second works #then the child completes on the second with the same transcript and calls nothing else",
    async (_why, steps, toolResults, poolRetried) => {
      // given / when
      const { record, world } = await runCategoryChild({
        runner,
        category: "unspecified-low",
        chain: [primary, second],
        scripts: { [primary]: steps },
        userFallbackChains: userChains,
      })

      // then: every call after the tool carried its result, so the second model continued the same transcript.
      expect(record.status).toBe("completed")
      expect(world.calls).toEqual([
        { model: primary, toolResults: 0 },
        ...(toolResults > 0 ? [{ model: primary, toolResults }] : []),
        ...(poolRetried ? [{ model: primary, toolResults }] : []),
        { model: second, toolResults },
      ])
    },
    60_000,
  )
})

describe.each(["in-process", "process", "host"] as const)("senpi's shipped default chain on a %s child", (runner) => {
  const { opus55, shippedRung } = chainIds(runner)

  test("#given no user fallback chains and a child designated only claude-opus-5-5 #when it hits its usage limit #then the shipped default rung is never called and the task fails typed", async () => {
    // given: the shipped default rung (claude-fable-5-2) is served on another account, so only that default could reach it.
    // Precondition: the engine still ships that chain, or this case would pass without proving anything.
    const { SettingsManager } = await loadSenpiBarrel()
    const shipped = SettingsManager.inMemory({}).getRetryFallbackSettings().chains
    expect(shipped[modelId(opus55)]?.map((rung) => rung.split(":")[0])).toContain(modelId(shippedRung))
    const { record, world } = await runCategoryChild({
      runner,
      category: "deep",
      chain: [opus55],
      scripts: { [opus55]: ["quota"] },
    })

    // then
    expect(calledModels(world)).toEqual([opus55])
    expect(calledModels(world)).not.toContain(shippedRung)
    expect(record.status).toBe("error")
    expect(record.failure_kind).toBe("model_chain_exhausted")
    expect(record.error_message).toContain(`${opus55}: usage limit (resets 3:20am)`)
  }, 60_000)
})

describe.each(["process", "host"] as const)("a single-rung %s child at a gateway limit (#17374)", (runner) => {
  test("#given a tool already ran #when the model reaches its limit #then the refusal keeps just the reset clock", async () => {
    // given
    const { opus55 } = chainIds(runner)
    const quotaMessage =
      "You've reached your usage limit for this billing cycle. Your limit resets 8:47pm. Private detail."

    // when
    const { record, world } = await runCategoryChild({
      runner,
      category: "deep",
      chain: [opus55],
      scripts: { [opus55]: [{ tool: "ls" }, { quotaMessage }] },
    })

    // then
    expect(world.calls).toEqual([
      { model: opus55, toolResults: 0 },
      { model: opus55, toolResults: 1 },
    ])
    expect(record.status).toBe("error")
    expect(record.failure_kind).toBe("model_chain_exhausted")
    expect(record.error_message).toContain(`${opus55}: usage limit (resets 8:47pm)`)
    expect(record.error_message).not.toContain("Private detail")
    expect(record.error_message).not.toContain("access_terminated_error")
  }, 60_000)
})

describe("a process child whose engine cannot hold its designated chain (#12759)", () => {
  const { primary, second, parent } = chainIds("process")

  test("#given an engine without retry_fallback_command, a working parent model and user chains that walk to it #when the child's model would hit its usage limit #then the child never starts, fails naming its chain, and no model is called, the parent's included", async () => {
    // given: the user's settings chain the child's only model to the parent's working model, so an engine
    // left on its own fallback settings would carry the child onto the parent's model after the limit.
    // when
    const { record, world } = await runCategoryChild({
      runner: "process",
      category: "deep",
      chain: [primary],
      scripts: { [primary]: ["quota"] },
      userFallbackChains: { [primary]: [parent, second] },
      engineHides: ["retry_fallback_command"],
    })

    // then
    expect(calledModels(world)).not.toContain(parent)
    expect(calledModels(world)).toEqual([])
    expect(record.status).toBe("error")
    expect(record.error_message).toBe(
      `Child prompt failed to start: the engine could not hold its designated model chain (${primary}) (chain_not_held: unsupported), and a child never runs outside its designated models.`,
    )
  }, 60_000)
})

describe("each child's designated chain on one socket host stays its own session's", () => {
  const { primary, second, parent, opus55, shippedRung } = chainIds("host")

  test("#given two children started together on one host with different chains #when every designated model is spent #then each walks only its own chain and the user's settings file is byte-identical", async () => {
    // given: A's chain keeps fallback on and has no opus55 key, so on B's session it would let the shipped
    // default reach shippedRung; B's turns fallback off, so on A's session A would never reach its second model.
    const scripts = { [primary]: ["quota"], [second]: ["quota"], [opus55]: ["quota"] } as const
    const userFallbackChains = { [primary]: [parent, second], [opus55]: [parent, second] }

    // when
    const { records, world: oneHost } = await runCategoryChildren(
      [
        { runner: "host", category: "unspecified-low", chain: [primary, second], scripts, userFallbackChains },
        { runner: "host", category: "deep", chain: [opus55], scripts, userFallbackChains },
      ],
      (adopted) => {
        world = adopted
      },
    )

    // then
    const [a, b] = records
    expect([...calledModels(oneHost)].sort()).toEqual([primary, second, opus55].sort())
    expect(calledModels(oneHost)).not.toContain(shippedRung)
    expect(a?.failure_kind).toBe("model_chain_exhausted")
    expect(a?.error_message).toContain(`${second}: usage limit (resets 3:20am)`)
    expect(a?.error_message).not.toContain(opus55)
    expect(b?.failure_kind).toBe("model_chain_exhausted")
    expect(b?.error_message).toContain(`${opus55}: usage limit (resets 3:20am)`)
    expect(b?.error_message).not.toContain(second)
    expect(sha256(oneHost.engineSettingsPath("host"))).toBe(sha256(oneHost.settingsPath))
  }, 90_000)
})
