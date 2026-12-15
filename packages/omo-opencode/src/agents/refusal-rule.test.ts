import { describe, expect, test } from "bun:test"
import { PROMPT_PRESET_MODEL_CASES, resolvePreset } from "@code-yeongyu/senpi/prompt-presets"
import { createAtlasAgent } from "./atlas/agent"
import { getHephaestusPrompt, isHephaestusSupportedModel } from "./hephaestus/agent"
import { nativePromptOptions, reconcileNativeModelPrompts, resolveNativePromptModel } from "./native-model-prompt"
import { coreStatesRefusalRule, REFUSAL_IS_FINAL_RULE } from "./refusal-rule"
import { createSisyphusAgent } from "./sisyphus-agent-factory"
import { buildSisyphusJuniorPrompt } from "./sisyphus-junior/agent"

// One model per Native preset (senpi's own case table) plus an uncatalogued model for the default core,
// so a new preset is covered without editing this file.
const ROUTES = [
  ...PROMPT_PRESET_MODEL_CASES.map((entry) => ({
    model: `${entry.providerID}/${entry.modelID}`,
    preset: entry.preset,
  })),
  { model: "synthetic/vendor/uncatalogued-model", preset: "default" },
]

// A rule-table core may word the rule its own way and report it by id instead (the gpt-6.3 core does): that copy
// counts as one, beside every copy of the shared text, so a frame that adds the shared rule after it counts two.
function ownWordingOf(model: string): number {
  const preset = resolvePreset(resolveNativePromptModel(model), { promptPreset: "auto" }, nativePromptOptions())
  return preset && coreStatesRefusalRule(preset) && !preset.prompt.includes(REFUSAL_IS_FINAL_RULE) ? 1 : 0
}

const rulesIn = (prompt: string | undefined, model: string) =>
  (prompt ?? "").split(REFUSAL_IS_FINAL_RULE).length - 1 + ownWordingOf(model)
const once = (prompt: string | undefined) => (prompt ?? "").split(REFUSAL_IS_FINAL_RULE).length - 1

const agents = [
  { name: "sisyphus", render: (model: string) => createSisyphusAgent(model).prompt },
  { name: "sisyphus-junior", render: (model: string) => buildSisyphusJuniorPrompt(model, false) },
  { name: "sisyphus-junior/tasks", render: (model: string) => buildSisyphusJuniorPrompt(model, true) },
  { name: "atlas", render: (model: string) => createAtlasAgent({ model }).prompt },
  { name: "hephaestus", render: (model: string) => getHephaestusPrompt(model), permits: isHephaestusSupportedModel },
]

describe("every agent prompt route carries the refusal-is-final rule exactly once", () => {
  test("the route table covers more than one preset", () => {
    expect(new Set(ROUTES.map((route) => route.preset)).size).toBeGreaterThan(1)
  })

  for (const agent of agents) {
    test(`${agent.name} carries the rule once on every route and after a runtime model switch`, () => {
      const routes = ROUTES.filter((route) => !agent.permits || agent.permits(route.model))
      expect(routes.length).toBeGreaterThan(0)
      const wrong: string[] = []
      for (const route of routes) {
        const prompt = agent.render(route.model)
        if (rulesIn(prompt, route.model) !== 1) wrong.push(route.model)
        const target = routes.find((other) => other.preset !== route.preset) ?? route
        const switched = [prompt ?? ""]
        reconcileNativeModelPrompts(switched, target.model)
        if (rulesIn(switched[0], target.model) !== 1) wrong.push(`${route.model} -> ${target.model}`)
      }
      expect(wrong).toEqual([])
    })
  }

  test.each([
    [
      "reports refusal-is-final among its rendered rules",
      { prompt: "core", renderedRuleIds: ["a", "refusal-is-final"] },
      true,
    ],
    [
      "reports rendered rules without refusal-is-final",
      { prompt: `core ${REFUSAL_IS_FINAL_RULE}`, renderedRuleIds: ["a"] },
      false,
    ],
    ["reports no rule ids and contains the shared text", { prompt: `core\n\n${REFUSAL_IS_FINAL_RULE}` }, true],
    ["reports no rule ids and lacks the shared text", { prompt: "core" }, false],
  ])("#given a core that %s #when asking whether it states the rule #then the answer is %p", (_case, core, states) => {
    expect(coreStatesRefusalRule(core)).toBe(states)
  })

  test("sisyphus-junior keeps the user's prompt_append after the rule", () => {
    const prompt = buildSisyphusJuniorPrompt("anthropic/claude-sonnet-5", false, "APPENDED_BY_THE_USER")
    expect(once(prompt)).toBe(1)
    expect(prompt.endsWith("APPENDED_BY_THE_USER")).toBe(true)
    expect(prompt.indexOf(REFUSAL_IS_FINAL_RULE)).toBeLessThan(prompt.indexOf("APPENDED_BY_THE_USER"))
  })
})
