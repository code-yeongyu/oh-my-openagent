import { expect, test } from "bun:test"

import { migrateAgentConfigToCategory } from "./agent-category"

test.each([
  ["google/gemini-3-flash", "unspecified-low"],
  ["openai/gpt-5.4", "deep"],
])("migrates %s to %s without losing agent overrides", (model, category) => {
  expect(migrateAgentConfigToCategory({ model, temperature: 0.2 })).toEqual({
    changed: true,
    migrated: { category, temperature: 0.2 },
  })
})
