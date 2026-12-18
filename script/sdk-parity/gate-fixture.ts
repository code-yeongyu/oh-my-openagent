import { readFileSync } from "node:fs"
import { join } from "node:path"

import { type Baseline, ORIGINAL_PATH, UNRESOLVED_PATH } from "./baseline"
import type { GateInput } from "./gate"
import { outcomeProducers } from "./outcome-producers"
import { allRows, loadDomainFiles, REPO_ROOT } from "./registry"
import type { Outcome } from "./scenario-run"
import type { Scenario } from "./scenarios"
import type { DeclaredVersions } from "./version-mask"

// The shared fixture of the gate's negative controls: the real rows and the original manifest, one scenario on
// threads.send, and two fixed heads, so each control changes exactly one input of gateReport. A control judges only the
// rows it names, except the rows the tree really builds: every other row's scenario list starts empty and every row in
// the original baseline starts unresolved, so a row another slice fills later never reaches a control's verdict. A row
// built today (filled per scenario-fill-owners.json, and absent from unresolved.json) keeps its real scenarios, and the
// controls hand the gate its real run evidence (conformance-fixture.ts headEvidence), so they judge the tree that ships.

const FILLED = new Set(
  Object.keys(
    (
      JSON.parse(readFileSync(join(REPO_ROOT, "script/sdk-parity/scenario-fill-owners.json"), "utf8")) as {
        readonly rows: Readonly<Record<string, string>>
      }
    ).rows,
  ),
)
export const rows = allRows(loadDomainFiles()).map((row) =>
  FILLED.has(row.id) ? row : { ...row, scenarios: { effect: [], refusal: [] } },
)
export const filledRows = rows.filter((row) => FILLED.has(row.id))
export const text = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8")
export const original = text(ORIGINAL_PATH)
// The committed goldens are stored masked (#15464); a control that needs a live outcome puts this tree's versions back.
export const liveGolden = (id: string, versions: DeclaredVersions): Outcome => {
  const committed = JSON.parse(text("script/sdk-parity/goldens.json")) as Record<string, Outcome>
  const golden = JSON.stringify(committed[id] ?? {})
  return JSON.parse(
    golden.split("<OMO_VERSION>").join(versions.omo).split("<ENGINE_VERSION>").join(versions.engine),
  ) as Outcome
}
const originalBaseline = JSON.parse(original) as Baseline
const stillUnresolved = new Set((JSON.parse(text(UNRESOLVED_PATH)) as Baseline).entries.map((entry) => entry.id))
// A call the contract removed since the original baseline was sealed is no row any more, so it leaves the set too.
const rowIds = new Set(rows.map((row) => row.id))
export const unresolved: Baseline = {
  ...originalBaseline,
  entries: originalBaseline.entries.filter(
    (entry) => rowIds.has(entry.id) && (!FILLED.has(entry.id) || stillUnresolved.has(entry.id)),
  ),
}
// These negative controls model the pre-T1b merge base. Real head evidence uses `unresolved` above.
export const beforeThreadReads: Baseline = {
  ...unresolved,
  entries: [
    ...unresolved.entries,
    ...originalBaseline.entries.filter(({ id }) => id === "threads.locate" || id === "threads.get"),
  ],
}
export const HEAD = "a".repeat(40)
export const PRODUCERS = outcomeProducers(REPO_ROOT)
export const EARLIER = "b".repeat(40)
const scenario: Scenario = {
  id: "s1",
  capability: "threads.send",
  surface: "native",
  argv: ["thread", "send", "x"],
}

export const input = (overrides: Partial<GateInput> = {}): GateInput => ({
  base: { rows, tools: [], outcomes: { s1: { exit: 2 } }, unresolved: beforeThreadReads.entries },
  head: { rows, tools: [], outcomes: { s1: { exit: 2 } }, unresolved: beforeThreadReads.entries },
  scenarios: [scenario],
  closures: new Map([["threads.send", new Set(["packages/omo-native/bin/lib/thread.js"])]]),
  changedFiles: [],
  outcomeProducers: PRODUCERS,
  body: "",
  headSha: HEAD,
  presentation: { base: [], head: [] },
  goldens: { base: {}, head: {} },
  versions: { base: undefined, head: { omo: "0.0.0", engine: "0.0.0" } },
  ...overrides,
})
