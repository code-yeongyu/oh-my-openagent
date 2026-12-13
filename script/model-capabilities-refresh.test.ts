import { describe, expect, test } from "bun:test"

import type { ModelCapabilitiesSnapshot } from "../packages/model-core/src/model-capabilities"
import {
  refreshModelCapabilitiesSnapshot,
  RETIRED_GPT_MINI_DISPLAY_NAME,
  RETIRED_GPT_MINI_ID as RETIRED_ID,
} from "./model-capabilities-refresh"

function snapshot(models: ModelCapabilitiesSnapshot["models"]): ModelCapabilitiesSnapshot {
  return { generatedAt: "2026-12-05T00:00:00.000Z", sourceUrl: "https://models.dev/api.json", models }
}

describe("refreshModelCapabilitiesSnapshot", () => {
  test("#given models.dev still lists the retired GPT Mini model under several providers #when the snapshot is refreshed #then none of those entries enters the tracked catalog and the refresh names them (#10283)", () => {
    // given
    const committed = snapshot({ "gpt-5.4": { id: "gpt-5.4", reasoning: true } })
    const upstream = snapshot({
      "gpt-5.4": { id: "gpt-5.4", reasoning: true },
      [RETIRED_ID]: { id: RETIRED_ID, family: "gpt-mini" },
      [`azure/${RETIRED_ID}`]: { id: `azure/${RETIRED_ID}`, family: "gpt-mini" },
      [`openai/${RETIRED_ID}-fast`]: { id: `openai/${RETIRED_ID}-fast`, family: "gpt-mini" },
      "brand-new-model": { id: "brand-new-model" },
    })

    // when
    const { snapshot: refreshed, changes, retired } = refreshModelCapabilitiesSnapshot(committed, upstream)

    // then
    expect(JSON.stringify(refreshed).toLowerCase()).not.toContain(RETIRED_ID)
    expect(changes.added).toEqual(["brand-new-model"])
    expect(retired).toEqual([`azure/${RETIRED_ID}`, RETIRED_ID, `openai/${RETIRED_ID}-fast`].sort())
  })

  test("#given an upstream entry whose display name is the retired model's #when the snapshot is refreshed #then that entry is dropped too", () => {
    // given
    const upstream = snapshot({ "vendor/renamed": { id: "vendor/renamed", family: RETIRED_GPT_MINI_DISPLAY_NAME } })

    // when
    const { snapshot: refreshed, retired } = refreshModelCapabilitiesSnapshot(snapshot({}), upstream)

    // then
    expect(refreshed.models["vendor/renamed"]).toBeUndefined()
    expect(retired).toEqual(["vendor/renamed"])
  })
})
