import { describe, expect, test } from "bun:test"

import { makeRecord } from "../tools/output/__fixtures__/records"
import { refusalOf } from "./model-refusals"

describe("the model a refusal names", () => {
  test.each([
    ["ollama/deepseek-v4.1-flash:1214", "ollama/deepseek-v4.1-flash:1214"],
    ["ollama/deepseek-v4.1-flash:1214:high", "ollama/deepseek-v4.1-flash:1214"],
    ["openai/gpt-6-sol:high", "openai/gpt-6-sol"],
  ])("#given a task on %s #when it is refused #then only a level is left out (#17742)", (model, named) => {
    const record = makeRecord({ task_id: "st_refusal_unit", model })
    expect(refusalOf(record, "overloaded", "2026-12-26T00:00:00.000Z").model).toBe(named)
  })
})
