import { describe, expect, test } from "bun:test"

import type { ResolvedModelRecord, TaskRecord } from "../state"
import type { TaskRecordStore } from "../store"
import { makeRecord } from "../tools/output/__fixtures__/records"
import { observeModelRefusals } from "./model-refusals"

const TAGGED: ResolvedModelRecord = {
  source: "category",
  provider: "ollama",
  model_id: "deepseek-v4.1-flash:1214",
  display: "ollama/deepseek-v4.1-flash:1214",
}

describe("observeModelRefusals with a tag in the model's name (#17742)", () => {
  for (const from of ["ollama/deepseek-v4.1-flash:1214", "ollama/deepseek-v4.1-flash:1214:high"]) {
    test(`#given a usage limit on ${from} #when the engine hops past it #then the refusal and the skipped rung name the tagged model`, () => {
      let record: TaskRecord = makeRecord({ task_id: "st_refusal_unit", resolved_model: TAGGED })
      const hops: string[] = []
      const observe = observeModelRefusals({
        store: {
          load: () => record,
          mutate: (_taskId: string, change: (record: TaskRecord) => TaskRecord | undefined) => {
            record = change(record) ?? record
          },
        } as unknown as TaskRecordStore,
        taskId: "st_refusal_unit",
        now: () => 0,
        onUsageLimitHop: (provider, modelId) => hops.push(`${provider}/${modelId}`),
      })
      observe({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "You have hit your weekly usage limit (resets 3pm)",
        },
      })
      const hop = { type: "retry_fallback_applied", from, to: "anthropic/claude-opus-5-6", reason: "usage-limit" }
      observe(hop)

      expect(record.model_refusals?.map((refusal) => refusal.model)).toEqual(["ollama/deepseek-v4.1-flash:1214"])
      expect(hops).toEqual(["ollama/deepseek-v4.1-flash:1214"])
    })
  }
})
