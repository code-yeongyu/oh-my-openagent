import { readFileSync, writeFileSync } from "fs"
import { resolve } from "path"
import type { ModelCapabilitiesSnapshot } from "../packages/model-core/src/model-capabilities"
import {
  fetchModelCapabilitiesSnapshot,
  MODELS_DEV_SOURCE_URL,
} from "../packages/omo-opencode/src/shared/model-capabilities-cache"
import { refreshModelCapabilitiesSnapshot } from "./model-capabilities-refresh"

const OUTPUT_PATH = resolve(import.meta.dir, "../packages/omo-opencode/src/generated/model-capabilities.generated.json")
const summaryFlag = process.argv.indexOf("--summary")
const SUMMARY_PATH = summaryFlag === -1 ? undefined : process.argv[summaryFlag + 1]

const LISTED_IDS = 60
const listed = (ids: string[]) => {
  if (ids.length === 0) return "none"
  const shown = ids
    .slice(0, LISTED_IDS)
    .map((id) => `\`${id}\``)
    .join(", ")
  return ids.length > LISTED_IDS ? `${shown}, and ${ids.length - LISTED_IDS} more` : shown
}

console.log(`Fetching model capabilities snapshot from ${MODELS_DEV_SOURCE_URL}...`)
const committed = JSON.parse(readFileSync(OUTPUT_PATH, "utf8")) as ModelCapabilitiesSnapshot
const { snapshot, changes, retired } = refreshModelCapabilitiesSnapshot(
  committed,
  await fetchModelCapabilitiesSnapshot(),
)

if (changes.added.length === 0 && changes.changed.length === 0) {
  console.log(`${OUTPUT_PATH} already matches models.dev; nothing written`)
} else {
  writeFileSync(OUTPUT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`)
  console.log(
    `Updated ${OUTPUT_PATH}: ${changes.added.length} added, ${changes.changed.length} changed, ${changes.keptWithoutUpstream.length} kept without an upstream entry, ${retired.length} retired upstream entries dropped`,
  )
}

if (SUMMARY_PATH !== undefined) {
  writeFileSync(
    SUMMARY_PATH,
    [
      `Automated refresh of \`packages/omo-opencode/src/generated/model-capabilities.generated.json\` from ${MODELS_DEV_SOURCE_URL}.`,
      "",
      "The refresh merges into the committed snapshot (#10665): entries models.dev carries are added or updated, and committed entries it does not carry are kept.",
      "",
      `- **Added (${changes.added.length}):** ${listed(changes.added)}`,
      `- **Changed (${changes.changed.length}):** ${listed(changes.changed)}`,
      `- **Kept without an upstream entry (${changes.keptWithoutUpstream.length}):** ${listed(changes.keptWithoutUpstream)}`,
      `- **Dropped as retired (${retired.length}):** ${listed(retired)}`,
      "",
    ].join("\n"),
  )
}
