import { describe, expect, test } from "bun:test"

import type { ModelCapabilitiesSnapshot } from "./model-capabilities"
import { mergeModelCapabilitiesSnapshots } from "./model-capabilities-snapshot-merge"

function snapshot(generatedAt: string, models: ModelCapabilitiesSnapshot["models"]): ModelCapabilitiesSnapshot {
  return { generatedAt, sourceUrl: "https://models.dev/api.json", models }
}

describe("mergeModelCapabilitiesSnapshots", () => {
  const committed = snapshot("2026-07-29T00:00:00.000Z", {
    "hand-scoped-model": { id: "hand-scoped-model", reasoning: true, limit: { context: 400_000 } },
    "openai/gpt-5.4": { id: "openai/gpt-5.4", reasoning: true, limit: { context: 1_000_000 } },
    "steady-model": { id: "steady-model", toolCall: true },
  })
  const upstream = snapshot("2026-12-05T00:00:00.000Z", {
    "openai/gpt-5.4": { id: "openai/gpt-5.4", reasoning: true, limit: { context: 1_050_000 } },
    "steady-model": { id: "steady-model", toolCall: true },
    "brand-new-model": { id: "brand-new-model", reasoning: false },
  })

  test("keeps a committed entry upstream does not carry (hand-scoped bare key)", () => {
    const { snapshot: merged } = mergeModelCapabilitiesSnapshots(committed, upstream)

    expect(merged.models["hand-scoped-model"]).toEqual(committed.models["hand-scoped-model"])
  })

  test("adds and updates the provider-scoped entries upstream carries", () => {
    const { snapshot: merged } = mergeModelCapabilitiesSnapshots(committed, upstream)

    expect(merged.models["brand-new-model"]).toEqual(upstream.models["brand-new-model"])
    expect(merged.models["openai/gpt-5.4"]?.limit?.context).toBe(1_050_000)
    expect(merged.generatedAt).toBe(upstream.generatedAt)
  })

  test("names what the refresh added, changed and kept", () => {
    const { changes } = mergeModelCapabilitiesSnapshots(committed, upstream)

    expect(changes).toEqual({
      added: ["brand-new-model"],
      changed: ["openai/gpt-5.4"],
      keptWithoutUpstream: ["hand-scoped-model"],
    })
  })

  test("reports no change when upstream says what the committed snapshot already says", () => {
    const { changes } = mergeModelCapabilitiesSnapshots(upstream, snapshot("2026-12-06T00:00:00.000Z", upstream.models))

    expect(changes).toEqual({ added: [], changed: [], keptWithoutUpstream: [] })
  })
})
