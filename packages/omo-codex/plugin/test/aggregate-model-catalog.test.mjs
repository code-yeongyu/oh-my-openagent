import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import test from "node:test"

import { root } from "./aggregate-plugin-fixture.mjs"

test("#given bundled model catalog #when inspected #then default verifier and worker roles are pinned", async () => {
  const catalog = JSON.parse(await readFile(join(root, "model-catalog.json"), "utf8"))

  assert.equal(catalog.version, "2026-12-12.gpt-6.3-astra-600k-high")
  assert.equal(catalog.current.model, "gpt-6.3-astra")
  assert.equal(catalog.current.model_context_window, 600000)
  assert.equal(catalog.current.model_reasoning_effort, "high")
  assert.equal(catalog.current.plan_mode_reasoning_effort, "xhigh")
  assert.deepEqual(catalog.roles.default, catalog.current)
  assert.deepEqual(catalog.roles.verifier, {
    model: "gpt-6.3-astra",
    model_reasoning_effort: "high",
  })
  assert.deepEqual(catalog.roles.worker, {
    model: "gpt-6.3-astra",
    model_reasoning_effort: "high",
  })
  assert.deepEqual(catalog.managedProfiles.at(-1), {
    version: "legacy.gpt-6.2-astra-600k-high",
    match: {
      model: "gpt-6.2-astra",
      model_context_window: 600000,
      model_reasoning_effort: "high",
      plan_mode_reasoning_effort: "xhigh",
    },
  })
})

test("#given bundled model catalog #when inspected #then no role or managed preset uses pure GPT-5.4", async () => {
  const catalog = JSON.parse(await readFile(join(root, "model-catalog.json"), "utf8"))

  const roleModels = Object.values(catalog.roles).map((role) => role.model)
  const managedModels = catalog.managedProfiles.map((profile) => profile.match.model)

  assert.equal([...roleModels, ...managedModels].includes("gpt-5.4"), false)
})

test("#given the post-compact context-window table #when inspected #then retired ChatGPT-account model slugs are absent", async () => {
  const content = await readFile(join(root, "components", "rules", "src", "post-compact-budget.ts"), "utf8")

  assert.doesNotMatch(content, /gpt-5\.(?:2|3-codex|4(?!-mini))/i)
})
