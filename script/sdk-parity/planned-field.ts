import { readFileSync } from "node:fs"
import { join } from "node:path"
import { PRINCIPAL_MATRIX, type MatrixLine } from "../../packages/omo-senpi/src/components/omo-sdk/contract"
import type { Baseline } from "./baseline"
import type { Row } from "./schema"
import type { ScenarioTableFile } from "./scenario-table"

/** Design amendment 12: a target obligation, not a TableScenario. It has no input, expected call, setup or run. */
export type PlannedField = {
  readonly row: string
  readonly field: string
  readonly capability: string
  readonly principal: "connector"
  readonly dependency: string
}
export const X1B_AUTHOR: PlannedField = {
  row: "threads.send",
  field: "author",
  capability: "author",
  principal: "connector",
  dependency: "X1b",
}
const receipt = (p: PlannedField) => `${p.row}/x1b-planned-connector-${p.field}`

export function plannedFieldProblems(
  p: PlannedField,
  rows: readonly Row[],
  baseline: Baseline,
  lines: readonly MatrixLine[],
  files: readonly ScenarioTableFile[],
): string[] {
  const row = rows.find((r) => r.id === p.row),
    gap = baseline.entries.find((r) => r.id === p.row)
  const problems: string[] = []
  if (
    p.row !== "threads.send" ||
    p.field !== "author" ||
    p.capability !== "author" ||
    p.principal !== "connector" ||
    p.dependency !== "X1b"
  )
    problems.push("only the amendment-12 connector author obligation is declared")
  if (!row || row.sdk !== p.row || !Object.hasOwn(row.input.properties, p.field))
    problems.push("planned field must exist on the named SDK row")
  if (!gap || gap.slice !== p.dependency || row?.today === "yes")
    problems.push("planned field needs the still-unresolved connector sender in X1b")
  const cell = lines.find(
    (l) =>
      l.slug === p.capability &&
      l.rows.includes(p.row) &&
      l.root === undefined &&
      l.input !== undefined &&
      Object.keys(l.input).length === 1 &&
      Object.hasOwn(l.input, p.field),
  )
  if (cell?.cells[p.principal]?.outcome !== "allow")
    problems.push("planned field lacks its exact conditional principal grant")
  if (
    files.some((f) =>
      f.scenarios.some((s) => s.id === receipt(p) || (s.row === p.row && s.kind === "effect" && p.field in s.input)),
    ) ||
    row?.scenarios.effect.includes(receipt(p)) ||
    row?.scenarios.refusal.includes(receipt(p))
  )
    problems.push("a planned obligation must never be executable or named as head evidence")
  return problems
}
export function plannedFieldsFor(rows: readonly Row[], files: readonly ScenarioTableFile[]) {
  const p = X1B_AUTHOR
  if (!rows.some((r) => r.id === p.row)) return { fields: new Set<string>(), problems: [] }
  const baseline: Baseline = JSON.parse(readFileSync(join(import.meta.dir, "unresolved.json"), "utf8"))
  const problems = plannedFieldProblems(p, rows, baseline, PRINCIPAL_MATRIX, files)
  return { fields: new Set(problems.length ? [] : [`${p.row}.${p.field}`]), problems }
}
