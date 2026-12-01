import { describe, expect, test } from "bun:test"

import { PORT_EFFECTS } from "../../packages/omo-senpi/src/components/omo-sdk/contract/ports"
import { type ConformanceContext, conformanceProblems } from "./conformance"
import { runEffectScenarios } from "./conformance-run"
import type { TableScenario } from "./expectation"
import { scenarioSetup } from "./fakes/setup"
import { allRows, loadDomainFiles } from "./registry"
import { loadScenarioTable } from "./scenario-table"

// #14951: each thread control of the root honours the call's signal and deadline_ms (contract/cancellation.ts HONOURED),
// so each has, by name, a cancellation scenario and a deadline scenario on the fakes' virtual clock (design amendment 23),
// judged here over the real root. A deadline that passes while the control reads is timeout with no write; one that passes
// after the write was sent is idempotency_uncertain.

const CONTROLS = ["interrupt", "close", "unload", "setModel", "setReasoning", "rename", "archive", "release"].map(
  (name) => `threads.${name}`,
)
const WAITS = /\/(caller-cancels|deadline-passes)/
const waits = loadScenarioTable()
  .flatMap((file) => file.scenarios)
  .filter((entry) => CONTROLS.includes(entry.row) && WAITS.test(entry.id))
const rows = allRows(loadDomainFiles()).filter((row) => CONTROLS.includes(row.id))
const CONTEXT: ConformanceContext = { effects: PORT_EFFECTS }

// The scenario judged alone: its row lists it under its own kind, so a problem is the scenario's, never the listing's.
async function judged(scenario: TableScenario): Promise<string[]> {
  const listed = rows.find((candidate) => candidate.id === scenario.row)
  if (listed === undefined) throw new Error(`no row ${scenario.row}`)
  const row = {
    ...listed,
    scenarios: {
      effect: scenario.kind === "effect" ? [scenario.id] : [],
      refusal: scenario.kind === "refusal" ? [scenario.id] : [],
    },
  }
  const records = await runEffectScenarios(rows, [{ scenario, setup: () => scenarioSetup(scenario) }])
  return conformanceProblems([row], new Set(), records, CONTEXT).filter(
    (problem) => problem.includes(`scenario ${scenario.id} `) || problem.includes(`scenario ${scenario.id}:`),
  )
}

const of = (id: string): TableScenario => {
  const found = waits.find((entry) => entry.id === id)
  if (found === undefined) throw new Error(`no scenario ${id}`)
  return found
}

describe("each thread control's wait scenarios over the real root (#14951)", () => {
  test("#given the table #then each control has a cancellation and a deadline scenario, and rename one after its write", () => {
    expect(waits.map((entry) => entry.id).toSorted()).toEqual(
      CONTROLS.flatMap((row) => [`${row}/caller-cancels`, `${row}/deadline-passes`])
        .concat("threads.rename/deadline-passes-after-write")
        .toSorted(),
    )
  })

  test.each(waits.map((entry) => entry.id))("#given %s #then it passes", async (id) => {
    expect(await judged(of(id))).toEqual([])
  })

  test.each(CONTROLS.map((row) => `${row}/deadline-passes`))(
    "#given %s expected to succeed #then the deadline's timeout fails it",
    async (id) => {
      const { refusal: _dropped, ...stated } = of(id)
      expect((await judged({ ...stated, kind: "effect" })).length).toBeGreaterThan(0)
    },
  )

  test("#given the deadline rows with an answer that does not wait #then the deadline never fires and they fail", async () => {
    for (const id of ["threads.rename/deadline-passes", "threads.rename/deadline-passes-after-write"]) {
      const stated = of(id)
      const instant = { ...stated, expect: stated.expect.map(({ result: _dropped, ...rest }) => rest) }
      expect((await judged(instant)).length).toBeGreaterThan(0)
    }
  })
})
