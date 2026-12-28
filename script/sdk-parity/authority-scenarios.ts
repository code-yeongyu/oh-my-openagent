import {
  assertedExpectation,
  type BehaviourChange,
  isPrincipal,
  type MatrixLine,
  PRINCIPAL_KINDS,
  type Refusal,
} from "../../packages/omo-senpi/src/components/omo-sdk/contract"
import type { ScenarioTableFile, TableScenario } from "./scenario-table"
import { PENDING_CELLS } from "../../packages/omo-senpi/src/components/omo-sdk/root/pending-cells"
const canonical = (value: unknown) => JSON.stringify(value)
// A root built for a principal that a boundary line (no input, no root option) of the scenario's row allows: what it
// shows, an effect or a refusal from behind the boundary, is the call's own (T1e #14953: a session's extension operations).
function allowedPrincipal(scenario: TableScenario, lines: readonly MatrixLine[]): boolean {
  if (!isPrincipal(scenario.principal)) return false
  const kind = PRINCIPAL_KINDS.find((candidate) => candidate === scenario.principal?.kind)
  if (kind === undefined) return false
  if (PENDING_CELLS.some((cell) => cell.call === scenario.row && cell.principal === kind)) return true
  return lines.some(
    (line) =>
      line.input === undefined &&
      line.root === undefined &&
      line.rows.includes(scenario.row) &&
      line.cells[kind].outcome === "allow",
  )
}

export function refusalScenarioProblems(
  refusals: readonly Refusal[],
  changes: readonly BehaviourChange[],
  files: readonly ScenarioTableFile[],
  lines: readonly MatrixLine[],
): string[] {
  const problems: string[] = []
  const byId = new Map(files.flatMap((file) => file.scenarios).map((scenario) => [scenario.id, scenario]))
  const byChange = new Map(changes.map((change) => [change.id, change]))
  const expected = new Set(refusals.map((refusal) => refusal.scenario))
  for (const refusal of refusals) {
    const scenario = byId.get(refusal.scenario)
    const at = `refusal ${refusal.scenario}`
    if (scenario === undefined) {
      problems.push(`${at}: no scenario in the scenario table`)
      continue
    }
    if (scenario.row !== refusal.row) problems.push(`${at}: the scenario is on row ${scenario.row}`)
    if (scenario.principal?.kind !== refusal.principal || !isPrincipal(scenario.principal))
      problems.push(`${at}: the scenario's root is not built for a ${refusal.principal} principal`)
    if (scenario.change !== refusal.change)
      problems.push(`${at}: the scenario is not tied to ${refusal.change ?? "no change"}`)
    const change = refusal.change === undefined ? undefined : byChange.get(refusal.change)
    if (change !== undefined && assertedExpectation(change).outcome === "allow") continue
    if (scenario.kind !== "refusal" || scenario.refusal !== refusal.code)
      problems.push(`${at}: the scenario must answer ${refusal.code}`)
    if (scenario.expect.length === 0 || scenario.expect.some((expectation) => expectation.count !== 0))
      problems.push(`${at}: a refusal is answered before any side effect; every expectation counts 0 calls`)
  }
  for (const scenario of files.flatMap((file) => file.scenarios))
    if (
      scenario.principal !== undefined &&
      scenario.change === undefined &&
      !expected.has(scenario.id) &&
      !allowedPrincipal(scenario, lines)
    )
      problems.push(
        `scenario ${scenario.id}: builds its root for a principal, but no cell of the matrix refuses or allows it`,
      )
  return problems
}

const assertsChange = (scenario: TableScenario, change: BehaviourChange): boolean => {
  const asserted = assertedExpectation(change)
  if (asserted.outcome === "allow") return scenario.kind === "effect"
  return scenario.kind === "refusal" && scenario.refusal === asserted.code
}

export function behaviourChangeProblems(
  changes: readonly BehaviourChange[],
  files: readonly ScenarioTableFile[],
): string[] {
  const problems: string[] = []
  const ids = changes.map((change) => change.id)
  if (canonical(ids) !== canonical(["B1", "B2", "B3", "B4", "B5", "B6", "B7"]))
    problems.push(`behaviour changes: the owner approved exactly B1 to B7, the table has ${ids.join(", ")}`)
  const byId = new Map(changes.map((change) => [change.id, change]))
  for (const change of changes) {
    if (change.exists === "today" && change.today.says.trim() === "")
      problems.push(`${change.id}: exists today, so it carries today's expectation`)
    if (change.exists === "new" && "today" in change) problems.push(`${change.id}: a new operation has no today`)
    if (change.evidence_present) problems.push(`${change.id}: no change's evidence exists at this head`)
  }
  for (const scenario of files.flatMap((file) => file.scenarios)) {
    if (scenario.change === undefined) continue
    const change = byId.get(scenario.change as BehaviourChange["id"])
    if (change === undefined) {
      problems.push(`scenario ${scenario.id}: names ${scenario.change}, not an approved change`)
      continue
    }
    if (!change.rows.includes(scenario.row))
      problems.push(`scenario ${scenario.id}: ${change.id} does not cover ${scenario.row}`)
    if (!assertsChange(scenario, change))
      problems.push(
        `scenario ${scenario.id}: asserts other than ${change.id}'s ${change.evidence_present || change.exists === "new" ? "approved" : "today"} expectation`,
      )
  }
  return problems
}
