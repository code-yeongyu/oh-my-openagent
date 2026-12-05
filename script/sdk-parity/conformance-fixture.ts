import type { ConformanceContext, EffectEvidence } from "./conformance"
import { loadScenarioRuns, PORT_CONTEXT, runEffectScenarios, type ScenarioRun } from "./conformance-run"
import type { ObservedCall, TableScenario } from "./expectation"
import { loadScenarioTable } from "./scenario-table"
import { filledRows, rows, unresolved } from "./gate-fixture"
import type { Row } from "./schema"

// The shared fixture of the conformance controls: threads.locate counted as built, a fake host whose listSessions read
// is observed, and a context classifying the host's operations (listSessions a read, kill and spawn effects).

// The fixture's fake host classifies kill and spawn as effects; every other port keeps the real classification, so a row
// the tree really builds is judged as the gate judges it.
export const CONTEXT: ConformanceContext = {
  ...PORT_CONTEXT,
  effects: { ...PORT_CONTEXT.effects, host: ["kill", "spawn"] },
}

const locate = rows.find((row) => row.id === "threads.locate")
if (locate === undefined) throw new Error("no threads.locate row")
export const built: Row = {
  ...locate,
  today: "yes",
  scenarios: {
    effect: ["threads.locate/by-id", "threads.locate/all-scope", "threads.locate/other-device"],
    refusal: [],
  },
}
export const builtRows = rows.map((row) => (row.id === "threads.locate" ? built : row))
export const open = new Set(unresolved.entries.map((entry) => entry.id).filter((id) => id !== "threads.locate"))

export const scenario = (
  id: string,
  scopeAll: boolean | undefined,
  target: "this_device" | "other_device" = "this_device",
): TableScenario => ({
  id: `threads.locate/${id}`,
  row: "threads.locate",
  kind: "effect",
  target,
  input: scopeAll === undefined ? { thread: "t1" } : { thread: "t1", all_scope: scopeAll },
  expect: [{ port: "host", op: "listSessions", args: { allScope: scopeAll === true } }],
})
// A fake host whose listSessions call is observed; the SDK member under test forwards its input to it.
export const run = (
  table: TableScenario,
  answer: unknown = { kind: "ok" },
  member = (calls: ObservedCall[], input: unknown) => {
    calls.push({
      port: "host",
      op: "listSessions",
      args: { allScope: Reflect.get(Object(input), "all_scope") === true, limit: 50 },
    })
    return answer
  },
): ScenarioRun => ({
  scenario: table,
  setup: () => {
    const calls: ObservedCall[] = []
    return { root: { threads: { locate: (input: unknown) => member(calls, input) } }, calls: () => calls }
  },
})
export const pair = [
  run(scenario("by-id", undefined)),
  run(scenario("all-scope", true)),
  run(scenario("other-device", undefined, "other_device")),
]

const headRows = new Set(filledRows.map((row) => row.id))
const namespaceOf = (id: string) => id.split(".", 1)[0] ?? id
export const headNamespaces = [...new Set([...headRows].map(namespaceOf))]
let drivers: ReturnType<typeof loadScenarioRuns> | undefined
const byNamespace = new Map<string, Promise<readonly EffectEvidence[]>>()

/** Fresh head evidence, shared by all contracts. Every real driver for a filled row still runs. */
export function namespaceEvidence(namespace: string): Promise<readonly EffectEvidence[]> {
  const cached = byNamespace.get(namespace)
  if (cached !== undefined) return cached
  const result = (drivers ??= loadScenarioRuns()).then((runs) =>
    runEffectScenarios(
      filledRows,
      runs.filter(({ scenario }) => headRows.has(scenario.row) && namespaceOf(scenario.row) === namespace),
    ),
  )
  byNamespace.set(namespace, result)
  return result
}

export async function headEvidence(): Promise<readonly EffectEvidence[]> {
  const records: EffectEvidence[] = []
  for (const namespace of headNamespaces) records.push(...(await namespaceEvidence(namespace)))
  return records
}

/** The real table scenarios of the rows the tree builds today, for a control that passes a table of its own. */
export const headScenarios: readonly TableScenario[] = loadScenarioTable()
  .flatMap((file) => file.scenarios)
  .filter((entry) => filledRows.some((row) => row.id === entry.row))
