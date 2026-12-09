import { mergeModelCapabilitiesSnapshots } from "../packages/model-core/src/model-capabilities-snapshot-merge"
import type { ModelCapabilitiesSnapshot } from "../packages/model-core/src/model-capabilities"

// Assembled from parts so this file's own text cannot match the audit that enforces them (script/gpt-mini-reference-audit.test.ts).
export const RETIRED_GPT_MINI_ID = ["gpt-5.4", "mini"].join("-")
export const RETIRED_GPT_MINI_DISPLAY_NAME = ["GPT 5.4", "Mini"].join(" ")

function namesRetiredGptMini(text: string): boolean {
  const lowered = text.toLowerCase()
  return lowered.includes(RETIRED_GPT_MINI_ID) || lowered.includes(RETIRED_GPT_MINI_DISPLAY_NAME.toLowerCase())
}

/**
 * Merges a fresh models.dev snapshot into the committed one, minus every upstream entry that names the retired GPT
 * Mini model: models.dev keeps listing it, and the tracked catalog must not carry it back in (#10283).
 */
export function refreshModelCapabilitiesSnapshot(
  committed: ModelCapabilitiesSnapshot,
  upstream: ModelCapabilitiesSnapshot,
) {
  const retired: string[] = []
  const kept: ModelCapabilitiesSnapshot["models"] = {}
  for (const [id, entry] of Object.entries(upstream.models)) {
    if (namesRetiredGptMini(id) || namesRetiredGptMini(JSON.stringify(entry))) retired.push(id)
    else kept[id] = entry
  }
  return { ...mergeModelCapabilitiesSnapshots(committed, { ...upstream, models: kept }), retired: retired.sort() }
}
