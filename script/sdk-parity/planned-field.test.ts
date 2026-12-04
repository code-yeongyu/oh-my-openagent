import { test, expect } from "bun:test"
import { PRINCIPAL_MATRIX, type MatrixLine } from "../../packages/omo-senpi/src/components/omo-sdk/contract"
import { allRows, loadDomainFiles } from "./registry"
import { loadScenarioTable } from "./scenario-table"
import { plannedFieldsFor, plannedFieldProblems, X1B_AUTHOR, type PlannedField } from "./planned-field"
import type { Baseline } from "./baseline"

const rows = allRows(loadDomainFiles()),
  files = loadScenarioTable()
const baseline: Baseline = {
  version: 1,
  entries: [{ id: "threads.send", slice: "X1b", issue: "#14954", gap: "trusted connector sender" }],
}
const check = (p = X1B_AUTHOR, b = baseline, l = PRINCIPAL_MATRIX, r = rows, f = files) =>
  plannedFieldProblems(p, r, b, l, f)
test("the declared X1b obligation is neither runnable nor evidence", () => {
  expect(check()).toEqual([])
  expect(files.flatMap((f) => f.scenarios).some((s) => s.id.includes("x1b-planned-connector-author"))).toBe(false)
})
test("widening the field, row, capability, principal or dependency is rejected", () => {
  for (const p of [
    { row: "threads.read" },
    { field: "summary" },
    { capability: "create" },
    { principal: "session" },
    { dependency: "T2" },
  ])
    expect(check({ ...X1B_AUTHOR, ...p } as PlannedField).length).toBeGreaterThan(0)
  expect(
    check(
      X1B_AUTHOR,
      baseline,
      PRINCIPAL_MATRIX.filter((l) => l.slug !== "author"),
    ).length,
  ).toBeGreaterThan(0)
})
test("cleared, built, wrong-owner, and missing-field rows cannot retain the declaration", () => {
  expect(check(X1B_AUTHOR, { version: 1, entries: [] }).length).toBeGreaterThan(0)
  expect(
    check(X1B_AUTHOR, { version: 1, entries: baseline.entries.map((e) => ({ ...e, slice: "T2" })) }).length,
  ).toBeGreaterThan(0)
  expect(
    check(
      X1B_AUTHOR,
      baseline,
      PRINCIPAL_MATRIX,
      rows.map((r) => (r.id === X1B_AUTHOR.row ? { ...r, today: "yes" } : r)),
    ).length,
  ).toBeGreaterThan(0)
  expect(
    check(
      X1B_AUTHOR,
      baseline,
      PRINCIPAL_MATRIX,
      rows.filter((r) => r.id !== X1B_AUTHOR.row),
    ).length,
  ).toBeGreaterThan(0)
})
test("promoting the planned identity to a run or a Row-Cleared scenario fails", () => {
  const id = "threads.send/x1b-planned-connector-author"
  const s = { id, row: "threads.send", kind: "effect" as const, input: { author: {} }, expect: [] }
  expect(
    check(X1B_AUTHOR, baseline, PRINCIPAL_MATRIX, rows, [...files, { domain: "threads", inert: {}, scenarios: [s] }]),
  ).toContain("a planned obligation must never be executable or named as head evidence")
  expect(
    check(
      X1B_AUTHOR,
      baseline,
      PRINCIPAL_MATRIX,
      rows.map((r) => (r.id === s.row ? { ...r, scenarios: { ...r.scenarios, effect: [id] } } : r)),
    ),
  ).toContain("a planned obligation must never be executable or named as head evidence")
})

test("the integrated planner reports a missing author on the in-scope send row", () => {
  const damaged = rows.map((row) => {
    if (row.id !== X1B_AUTHOR.row) return row
    const { author: _removed, ...properties } = row.input.properties
    return { ...row, input: { ...row.input, properties } }
  })
  expect(plannedFieldsFor(damaged, files).problems).toContain("planned field must exist on the named SDK row")
  expect(plannedFieldsFor(damaged, files).fields.size).toBe(0)
})
test("a refusal, a different or extra condition, or a root selector is not the grant", () => {
  const author = PRINCIPAL_MATRIX.find((l) => l.slug === "author")
  if (!author) throw new Error("missing author matrix fixture")
  const wrong: readonly Partial<MatrixLine>[] = [
    {
      cells: {
        ...author.cells,
        connector: { outcome: "refuse", code: "invalid_arguments" },
      },
    },
    { input: { summary: "x" } },
    { input: { author: { platform_user_id: "u1", display: "Ada" }, scope: true } },
    { root: { endpoint: "fixed" } },
  ]
  for (const change of wrong) {
    const matrix = PRINCIPAL_MATRIX.map((l) => (l.slug === "author" ? { ...l, ...change } : l))
    expect(check(X1B_AUTHOR, baseline, matrix)).toContain("planned field lacks its exact conditional principal grant")
  }
})
